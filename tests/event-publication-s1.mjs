import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-716 S1: durable admission for EPG, Watchlist, ratings delivery and the Letterboxd slot.
// Started is in tests/started-d1.mjs on the existing D1/R2 fixture. Offline. No production read or write.
import * as EventAuthorityModule from '../src/event-authority.js';
import * as EventRecordStoreModule from '../src/event-record-store.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {cooldownMs} from '../src/domain/orchestration-policy.js';
import {slotEventKey,slotInstanceId} from '../src/domain/letterboxd-slots.js';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const at='2026-11-29T12:26:58.000Z';
const objects=new Map();
let etag=1;
let failPuts=0;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>objects.get(key).body,text:async()=>JSON.stringify(objects.get(key).body)}:null;},
 async head(key){return objects.has(key)?{etag:String(objects.get(key).etag)}:null;},
 async put(key,body,options={}){
  if(failPuts>0&&String(key).startsWith('events/')){failPuts--;throw new Error('r2 down');}
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  const parsed=typeof body==='string'?JSON.parse(body):JSON.parse(Buffer.from(body).toString());
  objects.set(key,{etag:++etag,body:parsed});
  return {etag:String(etag)};
 },
};
const file=migrated(57);
const db=d1Standin(file);
const env={DB:db,BUCKET:bucket,EVENTS_PUBLICATION:'on',EPG_GENERATION_KEY:'epg/generation.json'};
const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,Math,Object,Array,Number,String,Error,Promise,parseInt,isNaN,structuredClone,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json'});
vm.runInContext(fs.readFileSync(new URL('../src/event-publication.js',import.meta.url),'utf8').replace(/^export /gm,''),ctx);
vm.runInContext(fs.readFileSync(new URL('../src/worker.js',import.meta.url),'utf8').replace('export default','globalThis.worker='),ctx);
vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-ratings.js',import.meta.url),'utf8')+'\nthis.RatingsExport=LetterboxdRatings;',ctx);
const slotCtx=vm.createContext({Date,JSON,Math,Object,Error,Promise,crypto:webcrypto,console,cooldownMs,slotEventKey,slotInstanceId,admittedPubMode:env=>Publication.admittedPubMode(env),readPublicationSchema:env=>Publication.readPublicationSchema(env),commitPublishedPayload:(target,event)=>Publication.commitPublishedPayload(target,event)});
Object.assign(slotCtx,{readEventAuthority:EventAuthorityModule.readEventAuthority,eventRoute:EventAuthorityModule.eventRoute,withLegacyEventWrite:EventAuthorityModule.withLegacyEventWrite,legacyBatchCondition:EventAuthorityModule.legacyBatchCondition,fenceStatement:EventAuthorityModule.fenceStatement,FENCE_VIOLATION:EventAuthorityModule.FENCE_VIOLATION,planEventInsert:EventRecordStoreModule.planEventInsert,publishEvent:EventRecordStoreModule.publishEvent});
vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-sync.js',import.meta.url),'utf8').replace(/^import .*$/gm,'').replace(/^export /gm,''),slotCtx);

let failInserts=0,failReadbacks=0,readbackHits=0;
const realPrepare=db.prepare.bind(db);
db.prepare=sql=>{
 const statement=realPrepare(sql);
 const insert=/^\s*INSERT\s+INTO\s+event_publication/i.test(sql);
 const readback=/FROM\s+event_publication/i.test(sql);
 const bind=statement.bind.bind(statement);
 statement.bind=function(...args){
  const bound=bind(...args);
  if(insert){const run=bound.run.bind(bound);bound.run=async function(){if(failInserts>0){failInserts--;throw new Error('d1 down');}return run.apply(this,arguments);};}
  if(readback){const first=bound.first.bind(bound);bound.first=async function(){if(failReadbacks>0){readbackHits++;if(readbackHits>1){failReadbacks--;readbackHits=0;throw new Error('readback down');}}return first.apply(this,arguments);};}
  return bound;
 };
 return statement;
};
const row=async id=>(await db.prepare('SELECT seq,type,occurred_at,payload_key FROM event_publication WHERE id=?').bind(id).first());
const saved=async()=>objects.get('sync.json')?.body;
const pub=(id)=>objects.get('events/pub/'+id+'.json')?.body;
const legacy=(id)=>[...objects.keys()].some(key=>key.startsWith('events/items/')&&key.endsWith('-'+id+'.json'));

const report={runId:'run-s1',updatedAt:'2026-11-29T10:00:00.000Z',watchlistCount:0,films:[],stats:{uniqueFilms:0}};
const epgBase={id:'epg-s1',type:'epg',at:report.updatedAt,films:0,archive:0,future:0,broadcasts:0,pub:2};
const removedFilm={id:'gone',title:'Gone',year:1999};
const watchBase={id:'watch-s1',type:'watchlist',at:report.updatedAt,added:[],removed:[removedFilm],pub:2};
let run={runId:'run-s1',stage:'epg',events:[structuredClone(epgBase),structuredClone(watchBase)],watchlist:[],watchlistRemovalFilms:[removedFilm]};

env.EVENTS_PUBLICATION='off';
await ctx.prepareEpgCompletion(env,run,report);
assert.equal(run.epgEventPending.pub,2,'a journal event admitted as pub 2 stays pub 2 after the flag is off');
assert.equal(run.events.find(item=>item.type==='watchlist').pub,2);
const frozenAt=run.completedAt;
const handover=run.removalRefs.ref;
assert.equal(handover.eventKey,'events/pub/watch-s1.json');
assert.equal(handover.at,run.events.find(item=>item.type==='watchlist').at);
assert.equal(pub('watch-s1'),undefined,'the removal reference is fixed before any watchlist payload');
objects.set('sync.json',{etag:++etag,body:structuredClone(run)});
run=structuredClone(await saved());
failInserts=1;
await ctx.flushEpgEvent(env,run);
assert.equal((await saved()).epgEventPending.at,frozenAt,'the persisted run still owes the epg event');
assert.equal(run.epgEventPending.at,frozenAt,'a failed index insert does not acknowledge the epg event');
assert.equal(await row('epg-s1'),null);
assert.equal(legacy('epg-s1'),false);
failReadbacks=1;
await ctx.flushEpgEvent(env,run);
assert.ok(run.epgEventPending,'a failed index readback does not acknowledge the epg event');
assert.equal((await row('epg-s1')).occurred_at,frozenAt);
const seq= (await row('epg-s1')).seq;
await ctx.flushEpgEvent(env,run);
assert.equal(run.epgEventPending,undefined);
assert.equal(pub('epg-s1').at,frozenAt);
assert.equal((await row('epg-s1')).seq,seq);
assert.equal(legacy('epg-s1'),false);
assert.equal((await saved()).epgEventPending,undefined);

failPuts=1;
const flushed=await ctx.flushWatchlistEvent(env,run);
assert.equal(flushed,false);
const owedWatch=await saved();
assert.equal(owedWatch.watchlistEventPending,true,'the persisted run still owes the watchlist event');
assert.equal(owedWatch.removalRefs.ref.eventKey,handover.eventKey);
assert.equal(owedWatch.removalRefs.ref.at,handover.at);
assert.equal(pub('watch-s1'),undefined);
assert.equal(await row('watch-s1'),null);
const watchAt=run.events.find(item=>item.type==='watchlist').at;
env.EVENTS_PUBLICATION='on';
assert.equal(await ctx.flushWatchlistEvent(env,run),true);
assert.equal(run.watchlistEventPending,undefined);
assert.equal(pub('watch-s1').at,watchAt);
assert.equal(pub('watch-s1').at,handover.at);
assert.equal(pub('watch-s1').removed[0].id,'gone');
assert.equal(pub('watch-s1').pub,2);
assert.equal(legacy('watch-s1'),false);

const plain={runId:'run-legacy',stage:'epg',events:[{...epgBase,id:'epg-legacy',pub:undefined},{...watchBase,id:'watch-legacy',pub:undefined}],watchlist:[]};
delete plain.events[0].pub;delete plain.events[1].pub;
env.EVENTS_PUBLICATION='on';
await ctx.prepareEpgCompletion(env,plain,report);
assert.equal(plain.epgEventPending.pub,undefined,'flush does not admit a journal event that was frozen without pub');
await ctx.flushEpgEvent(env,plain);
assert.equal(pub('epg-legacy'),undefined);
assert.equal(legacy('epg-legacy'),true);
assert.equal(await row('epg-legacy'),null);

const ratings=ctx.RatingsExport;
const owe=async(mode,id,flag)=>{
 objects.set('letterboxd/ratings/run.json',{etag:++etag,body:{state:'running',ratingsEventAt:at,publicationMode:mode,pendingEvents:[{event:{id,type:'ratings',at,films:1,...(mode===2?{pub:2}:{})},attempts:0,nextAt:0}]}});
 env.EVENTS_PUBLICATION=flag;
};
await owe(2,'ratings-frozen','off');
failInserts=1;
let reply=await ratings.reconcileEvent(env,Date.now());
assert.equal(reply.written,0);
assert.equal(objects.get('letterboxd/ratings/run.json').body.pendingEvents.length,1);
assert.equal(await row('ratings-frozen'),null);
reply=await ratings.reconcileEvent(env,Date.now()+3600000);
assert.ok(reply.written>=1);
assert.equal(pub('ratings-frozen').pub,2,'a run frozen at mode 2 still publishes after the flag is off');
assert.equal(legacy('ratings-frozen'),false);
await owe(undefined,'ratings-open','on');
reply=await ratings.reconcileEvent(env,Date.now());
assert.ok(reply.written>=1);
assert.equal(pub('ratings-open'),undefined,'a run frozen without a mode stays legacy after the flag is on');
assert.equal(await row('ratings-open'),null);
const terminal=async(mode,id,flag)=>{
 objects.set('letterboxd/ratings/run.json',{etag:++etag,body:{runId:id,state:'finished',finishedAt:at,trigger:'scheduled',diary:{counts:{pages:1,rows:1,added:0,updated:0},facts:{written:0,unchanged:0,skipped:0,conflicts:0}},...(mode===2?{publicationMode:2}:{})}});
 env.EVENTS_PUBLICATION=flag;
};
await terminal(2,'own-frozen','off');
reply=await ratings.reconcileEvent(env,Date.now());
assert.ok(reply.written>=1);
assert.equal(pub('own-frozen-ratings').pub,2,'ratingsEventOf keeps a terminal run frozen at mode 2 after the flag is off');
await terminal(undefined,'own-open','on');
reply=await ratings.reconcileEvent(env,Date.now());
assert.ok(reply.written>=1);
assert.equal(pub('own-open-ratings'),undefined,'ratingsEventOf keeps a terminal run without a mode on the legacy key after the flag is on');

const {sqliteSync}=await import('./sqlite-session.mjs');
const sql=text=>{const result=sqliteSync(['-bail',file],{input:text});if(result.status!==0)throw new Error(result.stderr);};
sql("INSERT INTO letterboxd_sync_mode (id,mode,epoch,changed_at,revision,write_id) VALUES (1,'cloudflare',1,'2026-11-30T16:00:00.000Z',1,'w');");
const mode={epoch:1};
const openSlot=async(key,due,claimFlag)=>{
 env.EVENTS_PUBLICATION=claimFlag;
 const claimed=await slotCtx.claimSlot(env,{key,dueAt:Date.parse(due)},mode,Date.parse(due));
 assert.equal(claimed.claimed,true);
 const watchAt=new Date(Date.parse(due)+600000).toISOString();
 const ratingsAt=new Date(Date.parse(due)+300000).toISOString();
 env.EVENTS_PUBLICATION=claimFlag==='on'?'off':'on';
 const updated=await slotCtx.updateSlot(env,claimed.slot,1,{phase:'reconciliation',watchlist_at:watchAt});
 assert.ok(updated,'the reconciliation phase records watchlist_at before close');
 const early=await slotCtx.slotEventRef(env,key);
 const id=slotEventKey(key,'watchlist');
 assert.ok(early.eventKey.startsWith('events/items/'),'AIR-799: claimFlag on still issues the items key');
 assert.equal(early.at,watchAt);
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM letterboxd_slot_event WHERE slot_key=?').bind(key).first()).n,0,'the reference exists before any outbox row');
 assert.equal(pub(id),undefined);
 const closed=await slotCtx.closeSlot(env,updated,{status:'finished',ratings:{outcome:'finished',at:ratingsAt},watchlist:{outcome:'committed',at:watchAt,snapshotVersion:1,total:1},epoch:1,now:Date.parse(due)+700000});
 assert.equal(closed.closed,true);
 const after=await slotCtx.slotEventRef(env,key);
 assert.equal(after.eventKey,early.eventKey);
 assert.equal(after.at,early.at);
 const stored=await db.prepare('SELECT type,at,payload_json,status FROM letterboxd_slot_event WHERE slot_key=?').bind(key).all();
 assert.equal(stored.results.length,2);
 for(const item of stored.results){
  const payload=JSON.parse(item.payload_json);
  assert.equal(item.status,'pending');
  assert.equal(payload.at,item.type==='watchlist'?watchAt:ratingsAt);
  assert.equal(payload.pub,undefined,'AIR-799: no slot payload is stamped pub:2');
 }
 return {watchAt,ratingsAt,eventKey:early.eventKey};
};
const ignoredOn=await openSlot('2026-11-30T1630','2026-11-30T16:30:00.000Z','on');
failPuts=2;
let delivered=await slotCtx.deliverEvents(env,{now:Date.parse('2026-11-30T16:42:00.000Z')});
assert.equal(delivered.delivered,0);
assert.equal(delivered.failed,2);
const owedRows=await db.prepare("SELECT status,attempts FROM letterboxd_slot_event WHERE slot_key=?").bind('2026-11-30T1630').all();
assert.equal(owedRows.results.length,2);
for(const item of owedRows.results){assert.equal(item.status,'pending');assert.ok(item.attempts>=1);}
assert.equal(await row(slotEventKey('2026-11-30T1630','ratings')),null);
failPuts=0;
env.EVENTS_PUBLICATION='on';
delivered=await slotCtx.deliverEvents(env,{now:Date.parse('2026-11-30T18:42:00.000Z')});
assert.equal(delivered.delivered,2);
const doneRows=await db.prepare("SELECT status FROM letterboxd_slot_event WHERE slot_key=?").bind('2026-11-30T1630').all();
for(const item of doneRows.results)assert.equal(item.status,'delivered');
for(const type of ['ratings','watchlist']){
 const id=slotEventKey('2026-11-30T1630',type);
 assert.equal(pub(id),undefined,'AIR-799: a leftover on still delivers items');
 assert.equal(legacy(id),true);
 assert.equal(type==='watchlist'?ignoredOn.watchAt:ignoredOn.ratingsAt,type==='watchlist'?ignoredOn.watchAt:ignoredOn.ratingsAt);
}
const legacySlot=await openSlot('2026-11-30T2230','2026-11-30T22:30:00.000Z','off');
await slotCtx.deliverEvents(env,{now:Date.parse('2026-11-30T22:42:00.000Z')});
for(const type of ['ratings','watchlist']){
 const id=slotEventKey('2026-11-30T2230',type);
 assert.equal(pub(id),undefined);
 assert.equal(legacy(id),true);
 assert.equal(await row(id),null);
}
assert.ok(legacySlot.eventKey.startsWith('events/items/'));
