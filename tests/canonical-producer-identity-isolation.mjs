// AIR-978 / ADR 0266: under sync, one local identity refusal quarantines that listed id as film_identity
// and the rest of the Producer proceeds; repair-lite retries later on the same (P,g) without a second passed outcome.
// Legacy producer mode and systemic identity codes still fail the snapshot closed. No migration 0060, no repaired Events.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf,migrationNames} from './schema-template.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';
import {acquireSealedSnapshot,reconcileProducerChain,reconcileProducerRecovery,runProducerWorkflow} from '../src/canonical-producer-workflow.js';
import {readCanonicalFreshness} from '../src/canonical-producer-driver.js';
import * as Store from '../src/canonical-producer-store.js';

const AT='2026-12-20T18:00:00.000Z';
const P='run-p',G=10;
const empty='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const MNFO='mnfoGetOut';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-iso-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const names=migrationNames();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const template=path.join(root,'t.sqlite');
migratedCopyOf(template,names);
sqlite(template,OPEN);
let n=0;
function database(){
 const file=path.join(root,'i-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 return file;
}
const envOf=file=>({DB:d1Standin(file)});
const addFilm=(file,id)=>sqlite(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('"+id+"',1,'"+id+"','"+AT+"')");
const addClaim=(file,filmId,lid,trusted=1,conflicting=0)=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+filmId+"','letterboxd','"+lid+"',"+trusted+","+conflicting+")");
const syncOwned=file=>sqlite(file,"UPDATE watchlist_membership_authority SET mode='sync',generation=1 WHERE id=1");
function publish(file,rawIds,{films}={}){
 const sha='f'.repeat(64);
 const docFilms=(films||rawIds.map(id=>({id,title:'T '+id}))).map(film=>JSON.stringify(film).replace(/'/g,"''"));
 const members=rawIds.map((id,ordinal)=>"('"+P+"','watchlist',"+ordinal+",'"+id+"')").join(',');
 sqlite(file,"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+P+"','published','"+AT+"','"+sha+"','"+AT+"');"+
  "INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('"+P+"','programme',0,'{\"films\":[]}'),('"+P+"','watchlist',0,'{\"films\":["+docFilms.join(',')+"]}');"+
  (members?"INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES "+members+";":''));
}
const receipts=file=>sqlite(file,"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+empty+"','"+empty+"','"+AT+"')");
const nonce=tag=>tag.replace(/./g,'a').slice(0,8)+'-bbbb-cccc-dddd-eeeeeeeeeeee';
async function runEpoch(env,epoch,tag){
 return runProducerWorkflow(env,{programmeRunId:P,epoch},{do:(name,fn)=>name==='nonce'?Promise.resolve(nonce(tag+String(epoch))):fn()},{hold:false});
}
const identityRows=file=>rows(file,"SELECT unit_id,state,code,kind FROM canonical_producer_unit_result WHERE kind='film_identity' ORDER BY unit_id");

{
 const skip=await Chain.reopenRepairChain({},{chain:{owner_state:'stopped',input_generation:10},generation:10,at:AT,nowMs:Date.parse(AT)});
 assert.equal(skip.state,'skip','repair reopen is complete-only');
}

{
 const file=database();syncOwned(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO],{films:[{id:'healthy',title:'Healthy'},{id:MNFO,title:'The Get Out 2026'}]});
 const snap=await acquireSealedSnapshot(envOf(file),P,{previousIds:[]});
 assert.equal(snap.ok,true,'a mixed listed set does not fail the snapshot closed under sync');
 assert.deepEqual(snap.films.map(item=>item.id),['film:tmdb:70']);
 assert.equal(snap.identityRefused.length,1);
 assert.deepEqual(snap.identityRefused[0],{id:MNFO,code:'producer_identity_unresolved'});
}

{
 const file=database();
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO]);
 const snap=await acquireSealedSnapshot(envOf(file),P,{previousIds:[]});
 assert.equal(snap.ok,false,'legacy producer mode still fails the snapshot closed');
 assert.equal(snap.code,'producer_identity_unresolved');
}

{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO],{films:[{id:'healthy',title:'Healthy'},{id:MNFO,title:'The Get Out 2026'}]});
 const created=[];
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const first=await runEpoch(env,launched.epoch||1,'mix');
 assert.equal(first.state,'complete','MNfO-shaped mixed list completes');
 assert.equal(one(file,'SELECT owner_state FROM canonical_producer_chain'),'complete');
 assert.equal(one(file,"SELECT pass_state FROM canonical_producer_run WHERE origin='epg'"),'passed');
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:70'"),1,'the healthy Film is kept');
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:"+MNFO+"'"),0,'no shadow Film from the quarantined lid');
 assert.equal(one(file,'SELECT COUNT(*) FROM watchlist_film'),0,'sync mode writes no membership');
 const quarantined=identityRows(file);
 assert.equal(quarantined.length,1);
 assert.deepEqual([quarantined[0].unit_id,quarantined[0].state,quarantined[0].code],[MNFO,'refused_recoverable','producer_identity_unresolved']);
 const freshness=await readCanonicalFreshness(env,{publishedGeneration:P+':'+G});
 assert.equal(freshness.freshness,'partial','live identity is not false current');
 assert.equal((await Store.epgRunForGeneration(env,{sourceGeneration:P+':'+G,coverage:true})).repairOpen,1);
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_producer_outcome WHERE outcome='passed'")),1);
 const idle=await reconcileProducerRecovery(env,{now:Date.parse(AT)+120000,hold:false});
 assert.deepEqual([idle.action,idle.rule,idle.reason],['noop',12,'identity_wait'],JSON.stringify(idle),'unresolved quarantine does not reopen');
 addFilm(file,'film:tmdb:90');addClaim(file,'film:tmdb:90',MNFO);
 created.length=0;
 const repair=await reconcileProducerRecovery(env,{now:Date.parse(AT)+240000,hold:false});
 assert.deepEqual([repair.action,repair.result,repair.epoch],['identity_repair','pending',2],JSON.stringify(repair));
 assert.equal(created.length,1);
 assert.equal(one(file,'SELECT owner_state FROM canonical_producer_chain'),'pending');
 const second=await runEpoch(env,2,'fix');
 assert.equal(second.state,'complete');
 assert.equal(second.repair,true,'repair-lite does not rebuild the ordinary pass');
 assert.equal(one(file,'SELECT owner_state FROM canonical_producer_chain'),'complete');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_producer_outcome WHERE outcome='passed'")),1,'no second passed outcome');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_producer_run WHERE origin='epg' AND pass_state='passed'")),1);
 assert.equal(identityRows(file)[0].state,'settled');
 assert.equal(one(file,"SELECT settled_by FROM canonical_producer_unit_result WHERE kind='film_identity'"),'prerequisite_resolved');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:P+':'+G})).freshness,'current');
 assert.equal((await Store.epgRunForGeneration(env,{sourceGeneration:P+':'+G,coverage:true})).repairOpen,0);
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:90'"),1);
}

{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO],{films:[{id:'healthy',title:'Healthy'},{id:MNFO,title:'The Get Out 2026',directors:[{id:'tmdb:1',name:'Director'}]}]});
 const created=[];
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal((await runEpoch(env,launched.epoch||1,'crd')).state,'complete');
 addFilm(file,'film:tmdb:90');addClaim(file,'film:tmdb:90',MNFO);
 sqlite(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb:1','director/tmdb:1',1,'"+AT+"')");
 created.length=0;
 const repair=await reconcileProducerRecovery(env,{now:Date.parse(AT)+240000,hold:false});
 assert.deepEqual([repair.action,repair.result,repair.epoch],['identity_repair','pending',2],JSON.stringify(repair));
 const second=await runEpoch(env,2,'crf');
 assert.equal(second.state,'complete');
 assert.equal(second.repair,true);
 assert.equal(one(file,'SELECT owner_state FROM canonical_producer_chain'),'complete');
 assert.equal(identityRows(file)[0].state,'settled','facts and Person units settle identity without a film_credits child');
 assert.equal(one(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE kind='film_credits'"),0,'repair-lite does not emit film_credits');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:P+':'+G})).freshness,'current');
}

{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO],{films:[{id:'healthy',title:'Healthy'},{id:MNFO,title:'The Get Out 2026',directors:[{id:'tmdb:1',name:'Director'}]}]});
 const created=[];
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal((await runEpoch(env,launched.epoch||1,'chd')).state,'complete');
 assert.equal(identityRows(file)[0].state,'refused_recoverable');
 addFilm(file,'film:tmdb:90');addClaim(file,'film:tmdb:90',MNFO);
 sqlite(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:other','director/tmdb:1',1,'"+AT+"')");
 created.length=0;
 const repair=await reconcileProducerRecovery(env,{now:Date.parse(AT)+240000,hold:false});
 assert.deepEqual([repair.action,repair.result,repair.epoch],['identity_repair','pending',2],JSON.stringify(repair));
 const second=await runEpoch(env,2,'chf');
 assert.equal(second.state,'complete');
 assert.equal(second.repair,true);
 assert.equal(one(file,'SELECT owner_state FROM canonical_producer_chain'),'complete');
 const identity=identityRows(file)[0];
 assert.equal(identity.state,'refused_recoverable','a failed person/credit child leaves the identity obligation live');
 assert.equal(identity.code,'producer_identity_unresolved');
 assert.equal(one(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE kind IN ('film_credits','person_mutation','person_state')"),0,'no child result rows');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_producer_outcome WHERE outcome='passed'")),1,'no second passed');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:P+':'+G})).freshness,'partial');
 assert.equal((await Store.epgRunForGeneration(env,{sourceGeneration:P+':'+G,coverage:true})).repairOpen,1);
}

{
 const file=database();syncOwned(file);receipts(file);
 publish(file,[MNFO,'nobody'],{films:[{id:MNFO,title:'The Get Out 2026'},{id:'nobody',title:'Nobody'}]});
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async()=>{}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const all=await runEpoch(env,launched.epoch||1,'all');
 assert.equal(all.state,'complete','an all-refused listed set still completes');
 assert.equal(identityRows(file).length,2);
 assert.ok(identityRows(file).every(row=>row.state==='refused_recoverable'));
 assert.equal(one(file,'SELECT COUNT(*) FROM film'),0);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:P+':'+G})).freshness,'partial');
}

{
 const file=database();syncOwned(file);receipts(file);
 publish(file,[]);
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async()=>{}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const emptyList=await runEpoch(env,launched.epoch||1,'emp');
 assert.equal(emptyList.state,'complete');
 assert.equal(identityRows(file).length,0);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:P+':'+G})).freshness,'current');
}

{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 addFilm(file,'film:tmdb:71');addClaim(file,'film:tmdb:71','clash',0,0);
 publish(file,['healthy','clash']);
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async()=>{}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const mixed=await runEpoch(env,launched.epoch||1,'amb');
 assert.equal(mixed.state,'complete');
 assert.equal(identityRows(file)[0].code,'producer_identity_ambiguous');
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:70'"),1);
}

{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 publish(file,['healthy',MNFO]);
 const created=[];
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal((await runEpoch(env,launched.epoch||1,'hr')).state,'complete');
 addFilm(file,'film:tmdb:90');addClaim(file,'film:tmdb:90',MNFO);
 created.length=0;
 const hourly=await reconcileProducerChain(env,{now:Date.parse(AT)+3600000,hold:false});
 assert.equal(hourly.identityRepair,1,JSON.stringify(hourly));
 assert.equal(created.length,1);
}

// ADR 0305: a repair pass that resolves a removed movie id to the moved Film writes none of the removed record's facts.
{
 const file=database();syncOwned(file);receipts(file);
 addFilm(file,'film:tmdb:70');addClaim(file,'film:tmdb:70','healthy');
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:70','tmdb','55',0,0)");
 publish(file,['healthy','tmdb_55'],{films:[{id:'healthy',title:'Healthy'},{id:'tmdb_55',title:'Removed record',original:'Removed record',canonicalIdentity:'tmdb:55'}]});
 const env={...envOf(file),PRODUCER_WORKFLOW:{create:async()=>{}}};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal((await runEpoch(env,launched.epoch||1,'ded')).state,'complete');
 sqlite(file,"DELETE FROM film_external_id WHERE scheme='tmdb' AND value='55';INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:90',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:90','tmdb_dead','55',0,0)");
 await reconcileProducerRecovery(env,{now:Date.parse(AT)+240000,hold:false});
 const second=await runEpoch(env,2,'dfx');
 assert.deepEqual([second.state,second.repair],['complete',true]);
 assert.equal(identityRows(file)[0].state,'settled');
 assert.deepEqual(rows(file,"SELECT original_title,canonical_identity FROM film WHERE id='film:tmdb:90'"),[{original_title:null,canonical_identity:null}]);
}
