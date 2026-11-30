// AIR-742: the v56 window of the same operator. Offline sqlite only. The historical 38-54 manifest is not the subject of these checks.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-backfill.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV56Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const MID=Date.parse('2026-11-30T13:30:00.000Z');
const at=ms=>()=>ms;
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason);return error;}assert.fail('expected '+reason);};
const A=(...args)=>['node','op',...args];
const sh=text=>createHash('sha256').update(text).digest('hex');
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const params=(through,start,over={})=>({window:'v56',through,start,manifestSha256:Op.v56ManifestSha256(),operatorSha256:Op.operatorSha256(),...over});
const run=(binding,p,{ctx=tracker(),clock=at(MID)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const world=upTo=>{
 const file=migrated(upTo);
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 return {file,db:d1Standin(file)};
};

{
 assert.equal(Op.V56_MANIFEST.length,5);
 assert.deepEqual(Op.V56_MANIFEST.map(item=>item.version),[57,58,59,60,61]);
 assert.deepEqual(Op.V56_TARGETS,[59,60,61]);
 for(const item of Op.V56_MANIFEST){
  const bytes=fs.readFileSync(item.file);
  assert.equal(sh(bytes),item.sha256);
  assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
  assert.ok(Op.stepStatements(item).length>=3);
 }
 assert.equal(serialize(buildV56Reference()),fs.readFileSync(Op.V56_REFERENCE_FILE,'utf8'));
 assert.ok(Op.loadV56Reference().at.get(56).size>100);
 assert.deepEqual(Op.MANIFEST.map(item=>item.version).at(-1),54,'the historical manifest still ends at 54');
}

{
 const good=['--target','iptv','--window','v56','--apply','--through','59','--start','56','--confirm','apply','--manifest-sha256',Op.v56ManifestSha256(),'--operator-sha256',Op.operatorSha256()];
 assert.equal(Op.parseArgs(A(...good)).params.window,'v56');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v56')).params.window,'v56');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v38')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...good.map(value=>value==='59'?'54':value))),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...good.map(value=>value==='56'?'38':value))),error=>error.reason==='usage');
}

{
 const {file,db}=world(56);
 const before=version(file);
 const out=await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}});
 assert.equal(out.writes,false);assert.equal(out.window,'v56');assert.equal(out.schemaVersion,56);assert.equal(out.chain.verified,true);
 assert.equal(out.filesPinned,true);assert.equal(out.historicalManifestSha256,Op.manifestSha256());
 assert.deepEqual(out.plan[59].remaining,[57,58,59]);assert.equal(out.plan[59].decision,'apply');
 assert.deepEqual(out.plan[60].remaining,[57,58,59,60]);assert.deepEqual(out.plan[61].remaining,[57,58,59,60,61]);
 assert.equal(out.knownAlternateUnconfirmed,false);assert.equal(out.inert.ok,true);
 assert.ok(out.unobservable.some(item=>item.startsWith('EVENTS_PUBLICATION')));
 assert.equal(version(file),before);
 const applied=await run(db,params(59,56));
 assert.equal(version(file),59);assert.deepEqual(applied.applied.map(item=>item.version),[57,58,59]);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM event_publication')[0].n,0);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM letterboxd_slot WHERE pub_mode IS NOT NULL')[0].n,0);
 assert.deepEqual(sql(file,'SELECT mode, generation FROM watchlist_discovery_wake')[0],{mode:'off',generation:0});
 assert.equal(sql(file,'SELECT COUNT(*) n FROM watchlist_discovery_ack')[0].n,0);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM watchlist_discovery_watermark')[0].n,0);
 assert.equal((await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}})).plan[59].decision,'already_at_target');
 await stop(run(db,params(61,56)),'start_mismatch');
 const rest=await run(db,params(61,59));
 assert.equal(version(file),61);assert.deepEqual(rest.applied.map(item=>item.version),[60,61]);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM canonical_producer_outcome WHERE outcome='repaired' OR n_recovered_sources IS NOT NULL")[0].n,0);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM projection_run WHERE reporting_baseline_gen IS NOT NULL OR last_closed_gen IS NOT NULL")[0].n,0);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM catalog_enrichment_episode_note')[0].n,0);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM catalog_enrichment_tick WHERE emission IS NOT NULL")[0].n,0);
}

{
 const {file,db}=world(56);
 const T='2026-11-30T12:00:00.000Z';
 sql(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-kept-e1-stopped','run-kept',1,'stopped',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"')");
 const before=sql(file,'SELECT id, outcome, state FROM canonical_producer_outcome');
 assert.equal(before.length,1);
 await run(db,params(61,56));
 const after=sql(file,'SELECT id, outcome, state, pub_mode, n_recovered_sources FROM canonical_producer_outcome');
 assert.equal(after.length,1);assert.equal(after[0].id,before[0].id);assert.equal(after[0].outcome,'stopped');assert.equal(after[0].pub_mode,null);assert.equal(after[0].n_recovered_sources,null);
 assert.equal(version(file),61);
}

{
 const {file,db}=world(58);
 sql(file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='2026-11-30T12:00:00.000Z' WHERE id=1");
 await stop(run(db,params(59,58)),'baseline_not_inert');
 assert.equal(version(file),58);
 const pub=world(57);
 const AT='2026-11-30T12:00:00.000Z';
 sql(pub.file,"INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('head','epg','"+AT+"','"+AT+"','events/pub/head.json')");
 await stop(run(pub.db,params(59,57)),'baseline_not_inert');
 assert.equal(version(pub.file),57);
}

{
 const {file,db}=world(56);
 sql(file,"INSERT INTO projection_run (projection, lease_id, lease_until) VALUES ('catalog_enrichment','held','2026-11-30T14:00:00.000Z') ON CONFLICT(projection) DO UPDATE SET lease_id='held', lease_until='2026-11-30T14:00:00.000Z'");
 await stop(run(db,params(59,56)),'enrichment_lease_held');
 const busy=world(56);
 await stop(run(busy.db,params(59,56),{clock:at(Date.parse('2026-11-30T13:58:00.000Z'))}),'hourly_tick_window');
}

{
 const {db}=world(56);
 await stop(run(db,params(59,56,{manifestSha256:'0'.repeat(64)})),'manifest_sha256_mismatch');
 await stop(run(db,params(60,57)),'start_mismatch');
 const early=world(56);sql(early.file,Op.stepStatements(Op.V56_MANIFEST[0]).slice(1,2).map(text=>text+';').join(''));
 assert.equal((await Op.execute('status',{binding:early.db,clock:at(MID),params:{window:'v56'}})).plan[59].decision,'partial_schema');
 await stop(run(early.db,params(59,56)),'partial_schema');
}

{
 const {file,db}=world(56);
 const refusing={prepare:s=>db.prepare(s),async batch(){throw new D1Error('statement','refused');}};
 await stop(run(refusing,params(59,56)),'statement_failed');
 assert.equal(version(file),56);
 const lostDb=world(56);
 const lost={prepare:s=>lostDb.db.prepare(s),async batch(statements){await lostDb.db.batch(statements);throw new Error('lost');}};
 await stop(run(lost,params(59,56)),'write_uncertain');
 assert.equal(version(lostDb.file),57);
 await stop(run(lostDb.db,params(59,56)),'start_mismatch');
 assert.equal((await run(lostDb.db,params(59,57))).applied.map(item=>item.version).join(','),'58,59');
}

{
 const {file,db}=world(56);
 const master=sql(file,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
 const row=master.find(item=>item.name==='canonical_producer_chain');
 const swapped=row.sql.replace("substr(updated_at, 11, 1) = 'T'","substr(created_at, 11, 1) = 'T'");
 assert.notEqual(swapped,row.sql);
 const report=Op.chainReportV56({schemaVersion:56,master:master.map(item=>item.name==='canonical_producer_chain'?{...item,sql:swapped}:item)});
 assert.equal(report.verified,false);
 assert.deepEqual(report.acceptedAlternates,[]);
 assert.equal(report.knownAlternateUnconfirmed,true);
 const verdict=Op.decideV56({schemaVersion:56,chain:report,windowFacts:{},quiet:{},markers:{},control:{}},{through:59,nowMs:MID});
 assert.equal(verdict.decision,'predecessor_unverified');
 assert.equal(verdict.detail,'known_alternate_unconfirmed');
 const live=await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}});
 assert.equal(live.chain.knownAlternateUnconfirmed,false,'a scratch chain built from the files is the canonical text');
}

console.log('d1-migration-window-v56: ok');
