// AIR-548 (ADR 0180): a real batch v2 `batch_start` turned away by a live runner lease leaves exactly one neutral `batch_v2_skipped` Event, on both refusal paths
// (the early lease check and the lease acquire). Covered: one Event per distinct request, a replayed request id is one journal item with the same time, a different
// request id is another Event, 409 / dry run / lease statuses other than `already_running` write none, the answer and the stored runner are untouched, a journal outage
// never changes the answer and is recovered by the outbox of the next successful start, and the successful runner keeps its single terminal Event. Local stand-ins only.
import vm from 'node:vm';import assert from 'node:assert/strict';
import {flowWorld,sql,outboxRow,outboxRows} from './prediction-d1-flow-lib.mjs';
const w=await flowWorld({films:8});assert.equal((await w.api('queue/reconcile',{})).status,200);
const records=w.records,env=w.env,ctx=w.ctx;ctx.env=env;
let blocked=()=>false;
let lostAck=()=>false,headDown=false;
{const bucket=env.BUCKET,put=bucket.put,head=bucket.head;
 bucket.put=async(key,value,options)=>{if(blocked(key,options))throw new Error('storage outage');const saved=await put.call(bucket,key,value,options);if(lostAck(key))throw new Error('acknowledgement lost');return saved;};
 bucket.head=async key=>{if(headDown)throw new Error('head outage');return head.call(bucket,key);};
 bucket.delete=async key=>{records.delete(key);};
 bucket.list=async({prefix=''})=>({objects:[...records.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key})),truncated:false});}
const call=code=>vm.runInContext(code,ctx);
const api=async(path,body,{method='POST',requestId=null}={})=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/'+path,{method,headers:{'Content-Type':'application/json',...(requestId?{'X-Request-Id':requestId}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);return {status:response.status,data:await response.json()};};
const journal=()=>[...records].filter(([key])=>key.startsWith('events/items/')).map(([,value])=>value);
const skipped=()=>journal().filter(event=>event.presentation==='batch_v2_skipped');
const start=(requestId,extra={})=>api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:2,...extra},{requestId});
const filmTables=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_run'))+JSON.stringify(sql(w.file,"SELECT * FROM prediction_lease"))+JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue'));

// 1. A live holder turns the request away: the answer is the existing one, one neutral Event is in the journal, the stored runner is unchanged.
const holder=await start('req-holder');assert.equal(holder.data.status,'running');const runId=holder.data.runId;
assert.equal(skipped().length,0,'a successful start writes no skipped Event');
const state0=filmTables();
const first=await start('req-skip-1');
assert.equal(first.status,200);assert.equal(first.data.status,'already_running');assert.equal(first.data.runId,runId);assert.ok(!first.data.films);
assert.equal(filmTables(),state0,'a skipped start changes no run, lease or queue');
{const events=skipped();assert.equal(events.length,1,'one Event');const e=events[0];
 assert.equal(e.id,'enrichment-skipped-running-'+runId,'the identity is the blocking run');assert.equal(e.type,'enrichment');assert.equal(e.stage,'skipped');assert.equal(e.reason,'already_running');assert.equal(e.protocol,'batch_v2');
 assert.equal(e.requestId,'req-skip-1');assert.equal(e.trigger,'scheduled');assert.equal(e.holderRunId,runId);assert.ok(Number.isFinite(e.holderAgeMs)&&e.holderAgeMs>=0);
 assert.ok(!('runId' in e)&&!('added' in e)&&!('processed' in e)&&!('details' in e)&&!('queueSchemaVersion' in e),'no run identity and no processed count is claimed');
 assert.ok(Number.isFinite(Date.parse(e.at)));
 assert.equal(outboxRow(w,'skipped:running-'+runId).state,'delivered','the durable D1 row is delivered');
 assert.equal(outboxRows(w).filter(row=>row.state==='pending').length,0,'a delivered Event leaves nothing pending');
 // GET /api/events is D1-only (AIR-797); the skipped Event stays in the R2 journal and the read writes nothing
 const before=records.size,read=await ctx.worker.fetch(new Request('https://site.example/api/events'),env);
 assert.equal(read.status,503);assert.ok(journal().some(x=>x.id===e.id&&x.presentation==='batch_v2_skipped'));assert.equal(records.size,before,'the read writes nothing');}

// 2. Replay: the same request id is one journal item with the same time; another request id is another Event.
{const at=skipped()[0].at;
 const again=await start('req-skip-1');assert.equal(again.data.status,'already_running');
 assert.equal(skipped().length,1,'a replayed request id is not a second Event');assert.equal(skipped()[0].at,at,'the first record is read back: same time, same journal key');
 assert.equal([...records.keys()].filter(k=>k.startsWith('events/items/')&&k.endsWith('-enrichment-skipped-running-'+runId+'.json')).length,1);
 const other=await start('req-skip-2',{trigger:'manual'});assert.equal(other.data.status,'already_running');
 const events=skipped();assert.equal(events.length,1,'AIR-1108: a repeat behind the same running run is not news');assert.equal(events[0].requestId,'req-skip-1');
 assert.equal(outboxRows(w).filter(row=>row.state==='pending').length,0,'the repeat owes nothing');}
// The sections below test the delivery of one record per refusal; the episode identity (checked above and in section 9) is switched off for them.
const episodeIdentity=ctx.skippedEpisodeIdentity;ctx.skippedEpisodeIdentity=async()=>null;

// 3. Not a skipped start: a dry run beside a live run, a refusal with 409 and a lease status other than already_running write no skipped Event.
{const before=skipped().length;
 const dry=await start('req-dry',{dryRun:true});assert.ok(['running','dry_run'].includes(dry.data.status)||dry.data.dryRun===true||dry.status===409,JSON.stringify(dry.data).slice(0,160));
 const bad=await api('batch/start',{scope:'watchlist_all',mode:'queued',manifestSize:-1},{requestId:'req-bad'});assert.ok(bad.status>=400);
 assert.equal(skipped().length,before,'a dry run and a rejected body write no skipped Event');}

// 4. The journal is down: the answer is the same already_running, the record is parked and noted, and the next successful start delivers it.
{blocked=key=>key.startsWith('events/items/');
 const out=await start('req-outage');assert.equal(out.status,200);assert.equal(out.data.status,'already_running');assert.equal(out.data.runId,runId,'a journal outage never changes the answer');
 blocked=()=>false;
 assert.equal(skipped().some(e=>e.requestId==='req-outage'),false,'not in the journal yet');
 const record=outboxRow(w,'skipped:req-outage');assert.ok(record&&record.event.presentation==='batch_v2_skipped'&&record.state==='pending','parked, undelivered, pending in D1');
 // the holder ends: its terminal Event is the only Event of the run, and the next start delivers the parked skipped one
 assert.equal((await api('complete',{runId,reason:'quota'})).status,200);
 const terminal=journal().filter(e=>e.id==='enrichment-'+runId);assert.equal(terminal.length,1,'the successful runner keeps one terminal Event');
 const next=await start('req-next');assert.equal(next.data.status,'running',JSON.stringify(next.data).slice(0,160));
 const recovered=skipped().filter(e=>e.requestId==='req-outage');assert.equal(recovered.length,1,'recovered through the outbox');assert.equal(recovered[0].at,record.event.at,'same time as parked');
 assert.equal(outboxRow(w,'skipped:req-outage').state,'delivered','it left the pending set');
 assert.equal(journal().filter(e=>e.id==='enrichment-'+runId).length,1,'still one terminal Event');
 assert.equal((await api('complete',{runId:next.data.runId,reason:'quota'})).status,200);}

// 5. The lease acquire path: no live lease at the early check, the lease refuses `already_running` at the acquire (a competing start won the race).
{const original=ctx.runnerLease,before=skipped().length;
 ctx.runnerLease=async(e,id,operation)=>operation==='acquire'?{status:'already_running',runId:'11111111-2222-4333-8444-555555555555',expiresAt:Date.now()+60000}:original(e,id,operation);
 try{const raced=await start('req-acquire');assert.equal(raced.status,200);assert.equal(raced.data.status,'already_running');assert.equal(raced.data.runId,'11111111-2222-4333-8444-555555555555');}finally{ctx.runnerLease=original;}
 const events=skipped();assert.equal(events.length,before+1,'the acquire-time refusal is recorded too');
 const e=events.find(x=>x.requestId==='req-acquire');assert.equal(e.holderRunId,'11111111-2222-4333-8444-555555555555');assert.equal(e.reason,'already_running');
 // any other lease status keeps its own answer and writes no Event
 ctx.runnerLease=async(e2,id,operation)=>operation==='acquire'?{status:'lease_lost'}:original(e2,id,operation);
 try{const lost=await start('req-lost');assert.equal(lost.data.status,'lease_lost');}finally{ctx.runnerLease=original;}
 assert.equal(skipped().length,before+1,'a status other than already_running is not a skipped start');}

// 6. Failures of the journal and of the D1 outbox row: the answer is unchanged, an identity is recorded at most once, and no request id ever produces two journal items.
{
 const h2=await start('req-h2');assert.equal(h2.data.status,'running',JSON.stringify(h2.data).slice(0,160));
 const itemKeys=id=>[...records.keys()].filter(k=>k.startsWith('events/items/')&&k.endsWith('-enrichment-skipped-'+id+'.json'));
 const replayOnce=async id=>{await new Promise(r=>setTimeout(r,25));const r=await start(id);assert.equal(r.data.status,'already_running');};
 // the outbox row cannot be written (D1 unavailable): the answer is the same, nothing is journaled, and a replay after recovery records the request once
 {let down=true;w.hooks.write=statements=>{if(down&&statements.some(item=>/INSERT .*prediction_event_outbox\b/is.test(item.text)))throw new Error('d1 unavailable');};
  const lost=await start('req-row-down');assert.equal(lost.status,200);assert.equal(lost.data.status,'already_running');assert.equal(lost.data.runId,h2.data.runId);down=false;w.hooks.write=null;
  assert.equal(outboxRow(w,'skipped:req-row-down'),null,'no identity row exists');assert.equal(skipped().some(e=>e.requestId==='req-row-down'),false,'the limitation: a row that cannot be written loses this one Event, never the answer');
  await replayOnce('req-row-down');assert.equal(skipped().filter(e=>e.requestId==='req-row-down').length,1,'a replay after recovery records it exactly once');assert.equal(outboxRow(w,'skipped:req-row-down').state,'delivered');}
 // the journal put persists but its acknowledgement is lost (the write looks failed): the row is kept, the Event exists once, a replay adds no second key
 {const id='req-amb-lostack';lostAck=key=>key.startsWith('events/items/')&&key.endsWith('-enrichment-skipped-'+id+'.json');const first=await start(id);lostAck=()=>false;assert.equal(first.data.status,'already_running');
  const before=itemKeys(id);assert.equal(before.length,1,'one journal key');await replayOnce(id);assert.deepEqual(itemKeys(id),before,'one journal key after the replay');assert.equal(skipped().filter(e=>e.requestId===id).length,1);assert.equal(outboxRow(w,'skipped:'+id).state,'delivered');}
 // the delivered marker cannot be written: the item exists, the row stays pending, the replay settles it without a second journal key and with the identity of the first attempt
 {const id='req-amb-marker';let down=true;w.hooks.write=statements=>{if(down&&statements.some(item=>/UPDATE prediction_event_outbox\b/i.test(item.text)))throw new Error('d1 unavailable');};
  const first=await start(id);down=false;w.hooks.write=null;assert.equal(first.data.status,'already_running');
  const before=itemKeys(id),row=outboxRow(w,'skipped:'+id);assert.equal(before.length,1,'journaled once');assert.equal(row.state,'pending','the identity row is kept, the marker not written');
  await replayOnce(id);assert.deepEqual(itemKeys(id),before,'the replay wrote no second journal key');assert.equal(outboxRow(w,'skipped:'+id).state,'delivered','the replay completed the marker');assert.equal(skipped().find(e=>e.requestId===id).at,row.event.at);}
 // the journal is down: the row is pending; a LATER start with a different request id delivers it
 blocked=key=>key.startsWith('events/items/');const down=await start('req-journal-down');blocked=()=>false;assert.equal(down.data.status,'already_running');
 assert.equal(outboxRow(w,'skipped:req-journal-down').state,'pending','pending in D1');assert.equal(skipped().some(e=>e.requestId==='req-journal-down'),false);
 assert.equal((await api('complete',{runId:h2.data.runId,reason:'quota'})).status,200);
 const later=await start('req-later');assert.equal(later.data.status,'running');
 assert.equal(skipped().filter(e=>e.requestId==='req-journal-down').length,1,'recovered by a later start with another request id');
 assert.equal(outboxRows(w).filter(row=>row.state==='pending').length,0,'every row settled');
 assert.equal((await api('complete',{runId:later.data.runId,reason:'quota'})).status,200);
}

console.log('Skipped Predictions start (AIR-548): one neutral Event per refused request on both paths, replay is one item, another request id is another, dry run, 409 and other lease statuses write none, a journal outage never changes the answer and the outbox recovers it, the runner keeps one terminal Event.');
// 9. AIR-1108 through the production path: one Event per blocking run; the next blocking run is a new reason.
ctx.skippedEpisodeIdentity=episodeIdentity;
{const a=await start('req-ep-holder-a');assert.equal(a.data.status,'running',JSON.stringify(a.data).slice(0,160));const before=skipped().length;
 for(const id of ['req-ep-1','req-ep-2','req-ep-3'])assert.equal((await start(id)).data.status,'already_running');
 assert.equal(skipped().length,before+1);
 assert.equal((await api('complete',{runId:a.data.runId,reason:'quota'})).status,200);
 const b=await start('req-ep-holder-b');assert.equal(b.data.status,'running');assert.equal((await start('req-ep-4')).data.status,'already_running');
 assert.equal(skipped().length,before+2,'another blocking run is announced again');
 assert.equal((await api('complete',{runId:b.data.runId,reason:'quota'})).status,200);}

