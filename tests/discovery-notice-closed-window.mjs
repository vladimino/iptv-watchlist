import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-ledger: what a failed hourly close does on each side of the switch while the write admission is CLOSED and D1 is responding (the Controller's "live D1 with closed admission is not a full outage").
// Real migrations on scratch sqlite behind the D1 stand-in, the REAL Events authority marker and admission carrier, the REAL shared publisher, and the Worker's real `deliverDiscoveryReportFailure`
// (vm-evaluated). The legacy side runs the real guard `guardLegacyEventWrite`. Offline; no production binding. It PROVES the hazard the window rule must exclude, it does not hide it:
//   before the switch (marker r2, carrier closed)  -> AIR-798: the refused legacy put is `lost`, the R2 ledger is not written, the census stays zero;
//   after the switch, carrier still closed         -> the direct D1 insert is refused (`event_write_closed`), D1 answers, and the Worker reports `lost` (the collapse of refused/unresolved);
//   after resume (carrier open)                    -> delivered.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as EventAuthority from '../src/event-authority.js';
import * as DiscoveryEventVisibilityD1 from '../src/discovery-event-visibility-d1.js';
import {ledgerCensus,LEDGER_KEYS} from '../scripts/discovery-ledger-census.mjs';

const setClosed=(file,closed)=>sql(file,`UPDATE event_write_admission SET closed=${closed},changed_at='2026-12-12T10:00:00.000Z',reason='c2' WHERE id=1`);
const objects=new Map();let etag=0;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>structuredClone(objects.get(key).body)}:null;},
 async put(key,body,options={}){const c=objects.get(key);if(options.onlyIf?.etagDoesNotMatch==='*'&&c)return null;if(options.onlyIf?.etagMatches&&(!c||String(c.etag)!==String(options.onlyIf.etagMatches)))return null;objects.set(key,{etag:++etag,body:JSON.parse(body)});return {etag:String(etag)};}
};
const clientOf=()=>({async get(key){const o=objects.get(key);if(!o)return null;const bytes=new TextEncoder().encode(JSON.stringify(o.body));return {etag:String(o.etag),body:new ReadableStream({start(c){c.enqueue(bytes);c.close();}})};}});

let envNow=null;
const legacyJournal=new Map();
const context=vm.createContext({console:{log(){},warn(){},error(){}},Date,JSON,Map,Set,Math,Number,String,Array,Object,Promise,URL,TextEncoder,TextDecoder,Uint8Array,EventAuthority,DiscoveryEventVisibilityD1,
 // the legacy journal put goes through the REAL legacy guard first, as every legacy R2 Event effect does
 writeDiscoveryEvent:async(env,event)=>{await EventAuthority.guardLegacyEventWrite(env);legacyJournal.set(event.id,event);return 'written';}});
vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/export default/g,'globalThis.worker='),context);
const failure=hourKey=>vm.runInContext('(e,h)=>deliverDiscoveryReportFailure(e,discoveryReportFailedEvent({at:h.slice(0,4)+"-"+h.slice(4,6)+"-"+h.slice(6,8)+"T"+h.slice(9,11)+":00:00.000Z",hourKey:h,generation:"a30f67e9",reason:"epg_priority",status:"failed",fault:null}))',context)(envNow,hourKey);

// ---- before the switch: marker r2, admission CLOSED ----
{
 const file=migrated();setClosed(file,1);
 envNow={DB:d1Standin(file),BUCKET:bucket};
 assert.equal(await failure('20261218T10'),'lost','a refused legacy put is lost: runtime never writes the retired ledger');
 assert.equal(legacyJournal.size,0);
 const seen=await ledgerCensus({client:clientOf()});
 assert.equal(seen.summary.zero,true,'AIR-798: no stranded ledger entry');
 assert.equal(Object.values(seen.summary.keys).includes('holds'),false);
}
// ---- after the switch, carrier still closed, D1 answering ----
{
 objects.clear();
 const file=migrated();switchEventsToD1(file);setClosed(file,1);
 envNow={DB:d1Standin(file),BUCKET:bucket};
 const direct=await DiscoveryEventVisibilityD1.publishDiscoveryNoticeD1(envNow,{id:'discovery-hour-a30f67e9-20261218T11',type:'discovery',kind:'report_failed',at:'2026-12-18T11:00:00.000Z',generation:'a30f67e9',reason:'epg_priority',status:null});
 assert.notEqual(direct.delivery,'delivered','the closed carrier refuses the direct D1 notice');
 assert.notEqual(direct.delivery,'lost','D1 answers: the adapter does NOT type this as the decision-13 outage');
 assert.equal(await failure('20261218T11'),'lost','HAZARD: the Worker collapses the typed refusal of a live D1 into `lost`');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0,'nothing landed');
 // ---- after resume: the same notice is delivered ----
 setClosed(file,0);
 assert.equal(await failure('20261218T11'),'delivered');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,1);
}
console.log('discovery notice closed window: before switch lost (no ledger), after switch lost while closed (hazard), after resume delivered');
