// AIR-716 S1: mode-2 fault, acknowledgement and retry for EPG, Watchlist, Started, ratings delivery and the slot outbox.
// Offline. The flag is on only inside this scratch database. No production read or write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {cooldownMs} from '../src/domain/orchestration-policy.js';
import {slotEventKey} from '../src/domain/letterboxd-slots.js';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const at='2026-11-29T12:26:58.000Z';
const objects=new Map();
let etag=1;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>objects.get(key).body}:null;},
 async put(key,body,options={}){
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(body)});
  return {etag:String(etag)};
 },
};
const db=d1Standin(migrated(57));
const env={DB:db,BUCKET:bucket,EVENTS_PUBLICATION:'on',EPG_GENERATION_KEY:'epg/generation.json'};
const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,Math,Object,Array,Number,String,Error,Promise,parseInt,isNaN,structuredClone,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json',cooldownMs,slotEventKey});
vm.runInContext(fs.readFileSync(new URL('../src/event-publication.js',import.meta.url),'utf8').replace(/^export /gm,''),ctx);
vm.runInContext(fs.readFileSync(new URL('../src/worker.js',import.meta.url),'utf8').replace('export default','globalThis.worker='),ctx);
vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-ratings.js',import.meta.url),'utf8')+'\nthis.RatingsExport=LetterboxdRatings;',ctx);
const slotCtx=vm.createContext({Date,JSON,Math,Object,Error,Promise,crypto:webcrypto,console,cooldownMs,slotEventKey,commitPublishedPayload:(target,event)=>Publication.commitPublishedPayload(target,event)});
vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-sync.js',import.meta.url),'utf8').replace(/^import .*$/gm,'').replace(/^export /gm,''),slotCtx);

let failInserts=0;
const realPrepare=db.prepare.bind(db);
db.prepare=sql=>{
 const statement=realPrepare(sql);
 if(failInserts>0&&/^\s*INSERT\s+INTO\s+event_publication/i.test(sql)){
  return {bind(){return {async run(){failInserts--;throw new Error('d1 down');},async first(){return null;},async all(){return {results:[]};}};}};
 }
 return statement;
};
const arm=()=>{failInserts=1;};

async function owedThenIndexed(event){
 arm();
 await assert.rejects(()=>ctx.writeEvent(env,event),error=>error.code==='event_publication_unavailable'||error.message==='d1 down'||error.code==='event_publication_not_read_back');
 assert.equal(await Publication.readPublicationRow(env,event.id),null);
 const again=await ctx.writeEvent(env,event);
 assert.ok(again===undefined||again);
 const row=await Publication.readPublicationRow(env,event.id);
 assert.equal(row.type,event.type);
 assert.equal(row.payload_key,'events/pub/'+event.id+'.json');
 assert.equal(objects.get(row.payload_key).body.pub,2);
 const seq=row.seq;
 await ctx.writeEvent(env,event);
 assert.equal((await Publication.readPublicationRow(env,event.id)).seq,seq);
}

const epg={id:'run-1-epg',type:'epg',at,pub:2,films:1,archive:0,future:0,broadcasts:0};
await owedThenIndexed(epg);
await assert.rejects(()=>ctx.writeEvent(env,{...epg,type:'watchlist'}),error=>error.code==='event_publication_identity');
assert.equal(objects.get('events/pub/run-1-epg.json').body.type,'epg');

const watch={id:'run-1-watchlist',type:'watchlist',at,pub:2,added:[],removed:[{id:'film-1',title:'Film',year:2001}]};
await owedThenIndexed(watch);

const started={id:'started-1',type:'started',at,pub:2,film:{id:'film-1',title:'Film',year:2001}};
await owedThenIndexed(started);
assert.equal(ctx.publicationAdmits(env),true);
const legacy={...env,EVENTS_PUBLICATION:'off'};
assert.equal(ctx.publicationAdmits(legacy),false);
await ctx.writeEvent(legacy,{id:'legacy-epg',type:'epg',at,films:0,archive:0,future:0,broadcasts:0});
assert.equal(objects.has('events/pub/legacy-epg.json'),false);
assert.equal(await Publication.readPublicationRow(env,'legacy-epg'),null);

const ratingsRun={schemaVersion:1,runId:'ratings-s1',trigger:'scheduled',state:'complete',publicationMode:2,startedAt:at,finishedAt:at,updatedAt:at,closedAt:at,ratingsEventAt:null,pendingEvents:[{event:{id:'ratings-s1-ratings',type:'ratings',at,pub:2,runId:'ratings-s1',state:'complete'},attempts:0,nextAt:0}]};
await bucket.put('letterboxd/ratings/run.json',JSON.stringify(ratingsRun));
arm();
const held=await ctx.RatingsExport.reconcileEvent(env);
assert.equal(held.written,0);
assert.equal((await (await bucket.get('letterboxd/ratings/run.json')).json()).pendingEvents.length,1);
assert.equal(await Publication.readPublicationRow(env,'ratings-s1-ratings'),null);
const delivered=await ctx.RatingsExport.reconcileEvent(env,Date.now()+3600000);
assert.ok(delivered.written>=1);
assert.equal((await (await bucket.get('letterboxd/ratings/run.json')).json()).pendingEvents,undefined);
const ratingsRow=await Publication.readPublicationRow(env,'ratings-s1-ratings');
assert.equal(ratingsRow.payload_key,'events/pub/ratings-s1-ratings.json');
assert.equal(objects.get(ratingsRow.payload_key).body.pub,2);

const slot='2026-11-29T1630';
const eventKey=slotEventKey(slot,'ratings');
await db.prepare("INSERT INTO letterboxd_slot (slot_key,due_at,series,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id,closed_at) VALUES (?,?,0,1,'finished','done',0,0,? ,1,'w1',?)").bind(slot,at,at,at).run();
await db.prepare("INSERT INTO letterboxd_slot_event (slot_key,type,event_key,at,payload_json,status,attempts) VALUES (?,?,?,?,?,'pending',0)").bind(slot,'ratings',eventKey,at,JSON.stringify({type:'ratings',at,pub:2,slotKey:slot})).run();
arm();
const slotHeld=await slotCtx.deliverEvents(env);
assert.equal(slotHeld.delivered,0);
assert.equal(slotHeld.failed,1);
assert.equal((await db.prepare("SELECT status FROM letterboxd_slot_event WHERE slot_key=?").bind(slot).first()).status,'pending');
assert.equal(await Publication.readPublicationRow(env,eventKey),null);
const slotDone=await slotCtx.deliverEvents(env,{now:Date.now()+3600000});
assert.equal(slotDone.delivered,1);
assert.equal((await db.prepare("SELECT status FROM letterboxd_slot_event WHERE slot_key=?").bind(slot).first()).status,'delivered');
const slotRow=await Publication.readPublicationRow(env,eventKey);
assert.equal(slotRow.type,'ratings');
assert.equal(slotRow.payload_key,'events/pub/'+eventKey+'.json');
assert.equal(objects.get(slotRow.payload_key).body.pub,2);

console.log('AIR-716 S1: EPG, watchlist, started, ratings and slot publication survive a failed index insert and the retry reads the same row');
