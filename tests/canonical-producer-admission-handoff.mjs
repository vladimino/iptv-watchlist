// AIR-949 / ADR 0241 decision 9, S8a. Offline proof on the real migration chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const H=await load('canonical-producer-admission-handoff.js');
const S=await load('canonical-producer-store.js');
const R=await load('canonical-producer-run.js');
const A=await load('canonical-producer-adapters.js');
const receipts=await load('canonical-receipts.js');
const {admitWatchlistItem}=await load('watchlist-admission-unified.js');
const {loadPageTools}=await import(pathToFileURL(path.resolve('scripts/letterboxd-identity-resolve.mjs')).href);
const {selectOwedAdmission,handoffOwed,recoverOwedAdmission,settleOwedReceipt,writeOwedFacts,resumeOwedFacts,completeOwedPass,DISCOVERY_OWED_SQL,SETTLED_BY_ADMISSION}=H;
const {openEpgRun,commitSlice}=S;
const {planFingerprint}=R;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air949-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||r.stdout);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const template=path.join(root,'template.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
}
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const start=Date.now();
const iso=ms=>new Date(start+ms).toISOString();
const AT=iso(0);
const LATER=iso(10*60*1000);
const AFTER=iso(20*60*1000);
const OPEN=[
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1",
 "UPDATE film_person_baseline SET state='verified' WHERE id=1",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1",
 "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"')",
 "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+AT+"')",
 "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE letterboxd_admission_authority SET mode='closed',generation=1",
 "UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+AT+"'",
 "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='p1',generation=1,watchlist_generation=1 WHERE id=1",
 "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1",
].join(';\n');
sqlite(template,OPEN);
let copies=0;
const fresh=()=>{const file=path.join(root,'c-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const envOf=file=>({DB:d1Standin(file)});
const store=(file,tmdb,state='current',kind='movie',year=1999)=>{
 const payload=JSON.stringify({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:(kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb,title:'Title '+tmdb,year});
 sqlite(file,'INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES ('+[q('tmdb_'+tmdb),q(String(tmdb)),q(kind),q((kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb),q('run-1'),'1',q(state),q(payload)].join(',')+')');
};

const file=fresh();
sqlite(file,[
 "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:22',1,'"+AT+"')",
 "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:22','tmdb','22',1,0)",
 "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:33',1,'"+AT+"')",
].join(';\n'));
for(const [id,kind,state] of [['44','movie','current'],['55','tv','current'],['66','movie','pending'],['22','movie','current'],['101','movie','current'],['102','movie','current'],['103','movie','current'],['104','movie','current'],['105','movie','current']])store(file,id,state,kind);

const page=await selectOwedAdmission(envOf(file),{listed:['tmdb_11','unresolved-lid','tmdb_22','tmdb_33','tmdb_44'],limit:2});
assert.deepEqual(page.items.map(item=>item.movie),['11','101','102']);
const next=await selectOwedAdmission(envOf(file),{listed:page.items.filter(item=>item.source==='watchlist').map(item=>item.raw),limit:2,afterListed:page.watchAfter,afterDiscovery:page.discoveryAfter});
assert.deepEqual(next.items.map(item=>item.movie),['103','104']);
const overlap=await selectOwedAdmission(envOf(file),{listed:['tmdb_44'],limit:20});
assert.deepEqual(overlap.items.find(item=>item.movie==='44').sources.sort(),['discovery','watchlist']);
assert.equal(overlap.items.filter(item=>item.movie==='44').length,1);
assert.equal(overlap.items.some(item=>item.movie==='22'||item.movie==='33'||item.movie==='55'||item.movie==='66'),false);
const explained=sqliteSync(['-bail',file],{input:"EXPLAIN QUERY PLAN "+DISCOVERY_OWED_SQL.replace('?',"''").replace('?',"2")+';',encoding:'utf8'});
assert.equal(explained.status,0);
assert.match(explained.stdout,/SEARCH a USING INDEX discovery_admission_identity \(media_kind=\? AND tmdb_id>\?\)/);

await assert.rejects(A.prePlanFilmFacts(envOf(file),{input:{id:'film:tmdb:11',at:AT,requireExisting:true,film:{contractVersion:1}},requestId:'epg:film_facts:pre'}),(error)=>error.code==='film_person_precondition');
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt")[0].n,0);

async function openRun(file,key,items){
 const units=[];
 for(const item of items)units.push({kind:'film_facts',id:item.target,unitDigest:await receipts.digestOf({kind:'film_facts',id:item.target,movie:item.movie})});
 units.sort((a,b)=>a.id<b.id?-1:1);
 const fingerprint=await planFingerprint({origin:'epg',event:key,units});
 const opened=await openEpgRun(envOf(file),{runKey:key,sourceGeneration:'p1:1',fingerprint,units,at:AT});
 assert.equal(opened.state,'created');
 return {fingerprint,run:opened.run,units};
}
const owed=[overlap.items.find(item=>item.movie==='44')];
const opened=await openRun(file,'air949',owed);
await assert.rejects(commitSlice(envOf(file),{run:opened.run,next:{cursor_kind:'film_facts',cursor_id:owed[0].target},writes:[],counts:{failed:1},at:AT,alongside:[["INSERT INTO canonical_write_receipt (request_id) VALUES ('x')",[]]]}));
assert.equal(rows(file,'SELECT COUNT(*) AS n FROM canonical_write_receipt')[0].n,0);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result")[0].n,0);
const handed=await handoffOwed(envOf(file),{run:opened.run,fingerprint:opened.fingerprint,items:owed,at:AT});
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_admission' AND state='pending'")[0].n,1);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE state='open' AND unit_id='film:tmdb:44'")[0].n,1);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM film WHERE id='film:tmdb:44'")[0].n,0);
await handoffOwed(envOf(file),{run:handed.run,fingerprint:opened.fingerprint,items:owed,at:LATER});
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_admission'")[0].n,1);

const lost=await recoverOwedAdmission(envOf(file),owed[0],{now:LATER});
assert.equal(lost.outcome,'admitted');
const again=await recoverOwedAdmission(envOf(file),owed[0],{now:LATER});
assert.equal(again.outcome,'present');
assert.equal(again.id,'film:tmdb:44');
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation_key='admission:tmdb:44' AND state='applied'")[0].n,1);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM film WHERE id='film:tmdb:44'")[0].n,1);
sqlite(file,"UPDATE film_person_authority SET mode='d1',cutover='held',generation=3 WHERE id=1");
await assert.rejects(settleOwedReceipt(envOf(file),owed[0],{at:LATER}));
assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE operation='film_admission'")[0].state,'pending');
sqlite(file,"UPDATE film_person_authority SET mode='d1',cutover='open',generation=4 WHERE id=1");
const settled=await settleOwedReceipt(envOf(file),owed[0],{at:LATER});
assert.equal(settled.state,'abandoned');
assert.equal(rows(file,"SELECT state,error_class FROM canonical_write_receipt WHERE operation='film_admission'")[0].error_class,SETTLED_BY_ADMISSION);

const due=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:44'")[0];
const written=await writeOwedFacts(envOf(file),{run:handed.run,row:due,at:LATER});
const revision=rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:44'")[0].revision;
const replayed=await writeOwedFacts(envOf(file),{run:handed.run,row:due,at:LATER});
assert.equal(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:44'")[0].revision,revision);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'")[0].n,1);
assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1999);
const revisionAfter=rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:44'")[0].revision;
assert.equal(written.state==='applied'||replayed.already===true||replayed.state==='noop'||replayed.state==='applied',true);
const resumed=await resumeOwedFacts(envOf(file),{run:handed.run,now:AFTER,at:AFTER});
assert.deepEqual(resumed.resumed,['film:tmdb:44']);
assert.equal(rows(file,"SELECT state FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:44'")[0].state,'settled');
await writeOwedFacts(envOf(file),{run:handed.run,row:due,at:AFTER});
assert.equal(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:44'")[0].revision,revisionAfter);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'")[0].n,1);
const done=await completeOwedPass(envOf(file),{run:(await S.readRun(envOf(file),{origin:'epg',runKey:'air949'})),at:AFTER});
assert.equal(done.state,'committed');
assert.equal(done.run.pass_state,'passed');
assert.equal(done.run.open_at_completion,0);

const other=fresh();
store(other,'77');
sqlite(other,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:lb:77',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:lb:77','tmdb','77',1,0);");
const wrongItem={source:'discovery',raw:'tmdb_77',movie:'77',target:'film:tmdb:77',sources:['discovery']};
const wrongRun=await openRun(other,'air949-wrong',[wrongItem]);
const wrongHand=await handoffOwed(envOf(other),{run:wrongRun.run,fingerprint:wrongRun.fingerprint,items:[wrongItem],at:AT});
const wrongResume=await resumeOwedFacts(envOf(other),{run:wrongHand.run,now:LATER,at:LATER});
assert.deepEqual(wrongResume.skipped,['film:tmdb:77']);
assert.equal(rows(other,"SELECT COUNT(*) AS n FROM film_metadata")[0].n,0);
assert.equal(rows(other,"SELECT state FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:77'")[0].state,'open');
const owedPass=await completeOwedPass(envOf(other),{run:wrongHand.run,at:LATER});
assert.equal(owedPass.state,'owed');

const systemic=fresh();
store(systemic,'44');store(systemic,'88','current','movie',2001);
const both=(await selectOwedAdmission(envOf(systemic),{listed:[],limit:10})).items;
const sysRun=await openRun(systemic,'air949-sys',both);
const sysHand=await handoffOwed(envOf(systemic),{run:sysRun.run,fingerprint:sysRun.fingerprint,items:both,at:AT});
for(const item of both){
 const admitted=await recoverOwedAdmission(envOf(systemic),item,{now:LATER});
 assert.equal(admitted.outcome,'admitted');
}
const base=d1Standin(systemic);
const wrapped={DB:new Proxy(base,{get(target,prop){
 if(prop!=='prepare')return target[prop];
 return sql=>{
  const prepared=target.prepare(sql);
  return new Proxy(prepared,{get(statement,key){
   if(key!=='bind')return statement[key];
   return (...params)=>{
    if(params.includes('film:tmdb:88')&&String(sql).includes('film_metadata')){const error=new Error('unavailable');error.code='film_person_unavailable';throw error;}
    return statement.bind(...params);
   };
  }});
 };
}})};
const stopped=await resumeOwedFacts(wrapped,{run:sysHand.run,now:LATER,at:LATER});
assert.equal(stopped.stopped,'stopped');
assert.equal(stopped.code,'film_person_unavailable');
assert.deepEqual(stopped.resumed,['film:tmdb:44']);
assert.equal(rows(systemic,"SELECT state FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:88'")[0].state,'open');
assert.equal(rows(systemic,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1999);

const watch=fresh();
const watchListed=await selectOwedAdmission(envOf(watch),{listed:['tmdb_10750'],limit:5});
const watchItem=watchListed.items.find(item=>item.movie==='10750');
assert.deepEqual(watchItem.sources,['watchlist']);
assert.equal(rows(watch,"SELECT COUNT(*) AS n FROM discovery_admission WHERE tmdb_id='10750'")[0].n,0);
const watchRun=await openRun(watch,'air949-watch',[watchItem]);
const watchHand=await handoffOwed(envOf(watch),{run:watchRun.run,fingerprint:watchRun.fingerprint,items:[watchItem],at:AT});
const tools=loadPageTools();
const markup=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8');
const detail={id:10750,title:'Toy Soldiers',original_title:'Toy Soldiers',release_date:'1991-06-07'};
const checked=()=>({fetched:{html:markup,landing:new URL('https://letterboxd.com/film/toy-soldiers/'),followCode:'1Vuo'},detail:{detail},observedAt:new Date().toISOString()});
const occurrence={lid:'1Vuo',slug:'toy-soldiers',firstSeenSnapshotId:'snap-1',firstSeenVersion:7,queuedAt:AT};
const admitted=await admitWatchlistItem(envOf(watch),occurrence,{fenceOldWriter:async()=>true,tools,now:()=>new Date().toISOString(),check:checked});
assert.equal(admitted.outcome,'admitted');
assert.equal(admitted.id,'film:tmdb:10750');
const watchReplay=await admitWatchlistItem(envOf(watch),occurrence,{fenceOldWriter:async()=>true,tools,now:()=>new Date().toISOString(),check:()=>{throw new Error('must not recheck');},envelope:admitted.envelope});
assert.equal(watchReplay.outcome,'present');
assert.equal(rows(watch,"SELECT COUNT(*) AS n FROM discovery_admission WHERE tmdb_id='10750'")[0].n,0);
assert.equal(rows(watch,"SELECT year FROM film_rated_admission WHERE film_id='film:tmdb:10750'")[0].year,1991);
assert.equal(rows(watch,"SELECT provenance_json FROM film_external_id WHERE film_id='film:tmdb:10750' AND scheme='tmdb'")[0].provenance_json.includes('"year"'),false);
await settleOwedReceipt(envOf(watch),watchItem,{at:LATER});
assert.equal(rows(watch,"SELECT state FROM canonical_write_receipt WHERE operation='film_admission' AND target_id='film:tmdb:10750' AND error_class='settled_by_film_admission'")[0].state,'abandoned');
const watchResumed=await resumeOwedFacts(envOf(watch),{run:watchHand.run,now:AFTER,at:AFTER});
assert.deepEqual(watchResumed.resumed,['film:tmdb:10750']);
assert.equal(rows(watch,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:10750'")[0].year,1991);
const watchDone=await completeOwedPass(envOf(watch),{run:(await S.readRun(envOf(watch),{origin:'epg',runKey:'air949-watch'})),at:AFTER});
assert.equal(watchDone.state,'committed');

const rolled=fresh();
store(rolled,'44','current','movie',1986);
const rolledItem=(await selectOwedAdmission(envOf(rolled),{listed:[],limit:5})).items[0];
const rolledRun=await openRun(rolled,'air949-roll',[rolledItem]);
await handoffOwed(envOf(rolled),{run:rolledRun.run,fingerprint:rolledRun.fingerprint,items:[rolledItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(rolled),rolledItem,{now:LATER})).outcome,'admitted');
sqlite(rolled,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
const blocked=await resumeOwedFacts(envOf(rolled),{run:rolledRun.run,now:LATER,at:LATER});
assert.equal(blocked.state,'superseded');
assert.equal(rows(rolled,"SELECT COUNT(*) AS n FROM film_metadata")[0].n,0);
const blockedPass=await completeOwedPass(envOf(rolled),{run:rolledRun.run,at:LATER});
assert.equal(blockedPass.state,'superseded');
assert.equal(rows(rolled,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-roll'")[0].pass_state,'passing');

const starved=fresh();
store(starved,'44');
const starvedItem=(await selectOwedAdmission(envOf(starved),{listed:[],limit:5})).items[0];
const starvedRun=await openRun(starved,'air949-due',[starvedItem]);
const starvedHand=await handoffOwed(envOf(starved),{run:starvedRun.run,fingerprint:starvedRun.fingerprint,items:[starvedItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(starved),starvedItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(starved),starvedItem,{at:LATER});
const blocker=await openRun(starved,'air949-block',[{source:'discovery',raw:'tmdb_1',movie:'1',target:'film:tmdb:1',sources:['discovery']}]);
const digest=rows(starved,"SELECT fingerprint,unit_digest FROM canonical_producer_unit_result WHERE run_key='air949-due'")[0];
const earlier=iso(-60*1000);
let sql='';
for(let i=0;i<50;i++)sql+="INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at) VALUES ('epg','air949-block',1,'film_facts','film:tmdb:b"+i+"','"+digest.fingerprint+"','"+digest.unit_digest+"','open','unit','film_person_precondition',1,'"+earlier+"','"+AT+"','"+AT+"');\n";
sqlite(starved,sql);
const progressed=await resumeOwedFacts(envOf(starved),{run:starvedHand.run,now:LATER,at:LATER});
assert.deepEqual(progressed.resumed,['film:tmdb:44']);
assert.equal(rows(starved,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE run_key='air949-block' AND state='open'")[0].n,50);
let movedPass=false;
const passEnv={DB:d1Standin(starved,{onBatch:async statements=>{if(!movedPass&&statements.some(item=>/pass_state='passed'/.test(item.text))){movedPass=true;sqlite(starved,"UPDATE published_epg_authority SET generation=2 WHERE id=1");}}})};
const racedDone=await completeOwedPass(passEnv,{run:(await S.readRun(envOf(starved),{origin:'epg',runKey:'air949-due'})),at:AFTER});
assert.equal(movedPass,true);
assert.equal(racedDone.state,'superseded');
assert.equal(rows(starved,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-due'")[0].pass_state,'passing');
assert.equal(rows(starved,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1999);

const changed=fresh();
store(changed,'44','current','movie',1986);
const changedItem=(await selectOwedAdmission(envOf(changed),{listed:[],limit:5})).items[0];
const changedRun=await openRun(changed,'air949-src',[changedItem]);
const changedHand=await handoffOwed(envOf(changed),{run:changedRun.run,fingerprint:changedRun.fingerprint,items:[changedItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(changed),changedItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(changed),changedItem,{at:LATER});
sqlite(changed,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.year',2002) WHERE tmdb_id='44'");
const changedWrite=await writeOwedFacts(envOf(changed),{run:changedHand.run,row:rows(changed,"SELECT * FROM canonical_producer_unit_result WHERE run_key='air949-src'")[0],at:AFTER});
assert.equal(changedWrite.reason,'source_changed');
const changedResume=await resumeOwedFacts(envOf(changed),{run:changedHand.run,now:AFTER,at:AFTER});
assert.deepEqual(changedResume.resumed,[]);
assert.equal(rows(changed,"SELECT COUNT(*) AS n FROM film_metadata")[0].n,0);
assert.equal(rows(changed,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-src'")[0].state,'open');
const changedPass=await completeOwedPass(envOf(changed),{run:(await S.readRun(envOf(changed),{origin:'epg',runKey:'air949-src'})),at:AFTER});
assert.equal(changedPass.state,'owed');
assert.equal(rows(changed,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-src'")[0].pass_state,'passing');
sqlite(changed,"DELETE FROM discovery_admission WHERE tmdb_id='44'");
const missingWrite=await writeOwedFacts(envOf(changed),{run:changedHand.run,row:rows(changed,"SELECT * FROM canonical_producer_unit_result WHERE run_key='air949-src'")[0],at:AFTER});
assert.equal(missingWrite.reason,'source_unavailable');
assert.equal(rows(changed,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-src'")[0].state,'open');

const raced=fresh();
store(raced,'44','current','movie',1972);
const racedItem=(await selectOwedAdmission(envOf(raced),{listed:[],limit:5})).items[0];
const racedRun=await openRun(raced,'air949-race',[racedItem]);
const racedHand=await handoffOwed(envOf(raced),{run:racedRun.run,fingerprint:racedRun.fingerprint,items:[racedItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(raced),racedItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(raced),racedItem,{at:LATER});
let movedWrite=false;
const racedEnv={DB:d1Standin(raced,{onBatch:async statements=>{if(!movedWrite&&statements.some(item=>/INSERT INTO film_metadata|UPDATE film_metadata/.test(item.text))){movedWrite=true;sqlite(raced,"UPDATE published_epg_authority SET generation=2 WHERE id=1");}}})};
const racedResume=await resumeOwedFacts(racedEnv,{run:racedHand.run,now:AFTER,at:AFTER});
assert.equal(movedWrite,true);
assert.deepEqual(racedResume.resumed,[]);
assert.equal(rows(raced,"SELECT COUNT(*) AS n FROM film_metadata")[0].n,0);
assert.equal(rows(raced,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-race'")[0].state,'open');
const racedPass=await completeOwedPass(envOf(raced),{run:racedHand.run,at:AFTER});
assert.equal(racedPass.state,'superseded');
assert.equal(rows(raced,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-race'")[0].pass_state,'passing');

const ownerRace=fresh();
store(ownerRace,'44','current','movie',1964);
const ownerItem=(await selectOwedAdmission(envOf(ownerRace),{listed:[],limit:5})).items[0];
const ownerRun=await openRun(ownerRace,'air949-owner',[ownerItem]);
const ownerHand=await handoffOwed(envOf(ownerRace),{run:ownerRun.run,fingerprint:ownerRun.fingerprint,items:[ownerItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(ownerRace),ownerItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(ownerRace),ownerItem,{at:LATER});
let ownerMoved=false;
const ownerEnv={DB:d1Standin(ownerRace,{onBatch:async statements=>{if(!ownerMoved&&statements.some(item=>/film_metadata/.test(item.text))){ownerMoved=true;sqlite(ownerRace,"UPDATE film_external_id SET conflicting=1 WHERE scheme='tmdb' AND value='44'");}}})};
const ownerResume=await resumeOwedFacts(ownerEnv,{run:ownerHand.run,now:AFTER,at:AFTER});
assert.equal(ownerMoved,true);
assert.deepEqual(ownerResume.resumed,[]);
assert.equal(rows(ownerRace,"SELECT COUNT(*) AS n FROM film_metadata")[0].n,0);
assert.equal(rows(ownerRace,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-owner'")[0].state,'open');

const routeRace=fresh();
store(routeRace,'44','current','movie',1955);
const routeItem=(await selectOwedAdmission(envOf(routeRace),{listed:[],limit:5})).items[0];
const routeRun=await openRun(routeRace,'air949-route',[routeItem]);
const routeHand=await handoffOwed(envOf(routeRace),{run:routeRun.run,fingerprint:routeRun.fingerprint,items:[routeItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(routeRace),routeItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(routeRace),routeItem,{at:LATER});
let heldRoute=false;
const routeEnv={DB:d1Standin(routeRace,{onBatch:async statements=>{if(!heldRoute&&statements.some(item=>/canonical_producer_unit_result/.test(item.text)&&/settled/.test(item.text))){heldRoute=true;sqlite(routeRace,"UPDATE film_person_authority SET mode='d1',cutover='held',generation=3 WHERE id=1");}}})};
const routeResume=await resumeOwedFacts(routeEnv,{run:routeHand.run,now:AFTER,at:AFTER});
assert.equal(heldRoute,true);
assert.deepEqual(routeResume.resumed,[]);
assert.equal(rows(routeRace,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1955);
assert.equal(rows(routeRace,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-route'")[0].state,'open');
sqlite(routeRace,"UPDATE film_person_authority SET mode='d1',cutover='open',generation=4 WHERE id=1");
const routeAgain=await resumeOwedFacts(envOf(routeRace),{run:(await S.readRun(envOf(routeRace),{origin:'epg',runKey:'air949-route'})),now:AFTER,at:AFTER});
assert.deepEqual(routeAgain.resumed,['film:tmdb:44']);
assert.equal(rows(routeRace,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE run_key='air949-route'")[0].settled_by,'applied');
assert.equal(rows(routeRace,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'")[0].n,1);

const settleLost=fresh();
store(settleLost,'44','current','movie',1944);
const lostItem=(await selectOwedAdmission(envOf(settleLost),{listed:[],limit:5})).items[0];
const lostRun=await openRun(settleLost,'air949-lost',[lostItem]);
const lostHand=await handoffOwed(envOf(settleLost),{run:lostRun.run,fingerprint:lostRun.fingerprint,items:[lostItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(settleLost),lostItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(settleLost),lostItem,{at:LATER});
let lostSettle=false;
const lostEnv={DB:d1Standin(settleLost,{onBatch:async statements=>{const settle=statements.find(item=>/canonical_producer_unit_result/.test(item.text)&&/settled/.test(item.text));if(settle&&!lostSettle){lostSettle=true;fs.writeFileSync('/tmp/settle.sql',settle.text);sqlite(settleLost,settle.text);throw new Error('reply lost after the settle');}}})};
const lostResume=await resumeOwedFacts(lostEnv,{run:lostHand.run,now:AFTER,at:AFTER});
assert.equal(lostSettle,true);
assert.deepEqual(lostResume.resumed,['film:tmdb:44']);
assert.equal(rows(settleLost,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE run_key='air949-lost'")[0].settled_by,'applied');
assert.equal(rows(settleLost,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1944);
assert.equal(rows(settleLost,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'")[0].n,1);

const noop=fresh();
store(noop,'44','current','movie',1933);
const noopItem=(await selectOwedAdmission(envOf(noop),{listed:[],limit:5})).items[0];
const noopRun=await openRun(noop,'air949-noop',[noopItem]);
const noopHand=await handoffOwed(envOf(noop),{run:noopRun.run,fingerprint:noopRun.fingerprint,items:[noopItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(noop),noopItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(noop),noopItem,{at:LATER});
const noopRow=rows(noop,"SELECT * FROM canonical_producer_unit_result WHERE run_key='air949-noop'")[0];
await writeOwedFacts(envOf(noop),{run:noopHand.run,row:noopRow,at:LATER});
assert.equal(rows(noop,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1933);
assert.equal(rows(noop,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-noop' AND pass_no=1")[0].state,'open');
let noopFlip=false;
const noopEnv={DB:d1Standin(noop,{onBatch:async statements=>{if(!noopFlip&&statements.some(item=>/canonical_producer_unit_result/.test(item.text)&&/settled/.test(item.text))){noopFlip=true;sqlite(noop,"UPDATE film_external_id SET conflicting=1 WHERE scheme='tmdb' AND value='44'");}}})};
const noopResume=await resumeOwedFacts(noopEnv,{run:noopHand.run,now:AFTER,at:AFTER});
assert.equal(noopFlip,true);
assert.deepEqual(noopResume.resumed,[]);
assert.equal(rows(noop,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-noop' AND pass_no=1")[0].state,'open');
const noopPass=await completeOwedPass(envOf(noop),{run:(await S.readRun(envOf(noop),{origin:'epg',runKey:'air949-noop'})),at:AFTER});
assert.equal(noopPass.state,'owed');
assert.equal(rows(noop,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-noop'")[0].pass_state,'passing');

const fact=fresh();
store(fact,'44','current','movie',1911);
const factItem=(await selectOwedAdmission(envOf(fact),{listed:[],limit:5})).items[0];
const factRun=await openRun(fact,'air949-fact',[factItem]);
const factHand=await handoffOwed(envOf(fact),{run:factRun.run,fingerprint:factRun.fingerprint,items:[factItem],at:AT});
assert.equal((await recoverOwedAdmission(envOf(fact),factItem,{now:LATER})).outcome,'admitted');
await settleOwedReceipt(envOf(fact),factItem,{at:LATER});
await writeOwedFacts(envOf(fact),{run:factHand.run,row:rows(fact,"SELECT * FROM canonical_producer_unit_result WHERE run_key='air949-fact'")[0],at:LATER});
assert.equal(rows(fact,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1911);
let factMoved=false;
const factEnv={DB:d1Standin(fact,{onBatch:async statements=>{if(!factMoved&&statements.some(item=>/canonical_producer_unit_result/.test(item.text)&&/settled/.test(item.text))){factMoved=true;sqlite(fact,"UPDATE film_metadata SET year=1912 WHERE film_id='film:tmdb:44'");}}})};
const factResume=await resumeOwedFacts(factEnv,{run:factHand.run,now:AFTER,at:AFTER});
assert.equal(factMoved,true);
assert.deepEqual(factResume.resumed,[]);
assert.equal(rows(fact,"SELECT state FROM canonical_producer_unit_result WHERE run_key='air949-fact' AND pass_no=1")[0].state,'open');
assert.equal(rows(fact,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1912);
const factPass=await completeOwedPass(envOf(fact),{run:(await S.readRun(envOf(fact),{origin:'epg',runKey:'air949-fact'})),at:AFTER});
assert.equal(factPass.state,'owed');
assert.equal(rows(fact,"SELECT pass_state FROM canonical_producer_run WHERE run_key='air949-fact'")[0].pass_state,'passing');

for(const name of ['worker.js','canonical-producer-workflow.js','canonical-discovery-admission-producer.js']){
 assert.equal(fs.readFileSync('src/'+name,'utf8').includes('canonical-producer-admission-handoff'),false);
}
console.log('canonical-producer-admission-handoff: ok');
