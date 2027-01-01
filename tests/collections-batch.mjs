// AIR-1324: the collection_members batch action of /mcp/site, through the built Worker on the real migration chain with Events on D1. Offline scratch sqlite; no network or production.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,AUD,ADMIN_AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';

const T='2026-12-01T00:00:00.000Z';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE event_authority SET mode='d1',generation=1,switched_at='"+T+"';";
const pad=n=>'film:'+String(n).padStart(8,'0')+'-0000-4000-8000-000000000000';
const TOTAL=1000;
// Long Cyrillic titles: the worst case of the answer size.
const films=Array.from({length:TOTAL},(_,at)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${pad(at)}',1,NULL,'${'Ж'.repeat(100)} ${at}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${pad(at)}','tmdb','${1000+at}',1,0);INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${pad(at)}',1,2025,'[]','{}','${T}');`).join('');
const file=migrated();
exec(file,'BEGIN;'+OPEN+STAGE_A_OPEN_SQL+films+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','${pad(1)}','${T}');COMMIT;`);
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const bundle=await loadBundle(),jwt=await Probe(bundle).jwt();
const count=table=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const rows=table=>['collection_manual_addition','collection_exclusion','collection_global_exclusion','event_record'].map(count);
const events=()=>sql(file,"SELECT details FROM event_record WHERE type='collection' ORDER BY seq").map(row=>JSON.parse(row.details));
const batchEvents=()=>events().filter(event=>event.kind==='batch');

const tool=async(name,args)=>{
 const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body}),env,{waitUntil(){}});
 const {result,error}=await response.json();
 assert.ok(result,JSON.stringify(error));
 return {error:result.isError===true,data:result.structuredContent??null,text:result.content?.[0]?.text??'',bytes:body.length};
};
const good=result=>{assert.equal(result.error,false,JSON.stringify(result.data??result.text).slice(0,600));return result.data;};
let keys=0;
const confirmRaw=args=>tool('admin_execute',{action:'collection_members',step:'confirm',idempotencyKey:'batch-'+String(++keys).padStart(12,'0'),...args});
const confirm=async args=>good(await confirmRaw(args)).confirmation;
const run=confirmation=>tool('admin_execute',{action:'collection_members',step:'run',confirmation});
const preview=args=>tool('admin_preview',{action:'collection_members',...args});
const act=async args=>good(await run(await confirm(args)));
const C='collection:1';
const one=(action,args)=>tool('admin_execute',{action,step:'confirm',idempotencyKey:'single-'+String(++keys).padStart(12,'0'),...args}).then(good).then(out=>tool('admin_execute',{action,step:'run',confirmation:out.confirmation})).then(good);
const create=await one('collection_create',{collectionName:'Best 2025'});
const id=sql(file,'SELECT id FROM collection')[0].id;
assert.ok(create&&id.startsWith('collection:'));
const ids=(from,to)=>Array.from({length:to-from},(_,at)=>pad(from+at));
const of=(change,filmIds,more={})=>({collectionBatchChange:change,collectionFilmIds:filmIds,...(change.endsWith('global')?{}:{collectionId:id}),...more});

// ---- refusals: nothing is written ----
{
 const before=rows();
 for(const [args,error] of [[of('add',[pad(0),'film:none']),'collection_film_unknown'],[of('add',['tmdb_1000']),'collection_invalid'],[{...of('add',[pad(0)]),collectionId:undefined},'collection_invalid'],
  [{...of('exclude_global',[pad(0)]),collectionId:id},'collection_invalid'],[{...of('add',[pad(0)]),collectionId:'collection:none'},'collection_unknown']]){
  const clean=JSON.parse(JSON.stringify(args));
  assert.equal((await preview(clean)).data.error,error);
  assert.equal((await confirmRaw(clean)).data.error,error);
 }
 assert.deepEqual((await preview(of('add',[pad(0),'film:none','film:none']))).data.filmIds,['film:none'],'the unknown Films are named');
 assert.equal((await preview(of('add',[...ids(0,TOTAL),pad(0)]))).error,true,'over the list bound');
 assert.deepEqual(rows(),before);
}

// ---- add: duplicate, redirected, already member, excluded, global; one Event ----
await one('collection_member',{collectionId:id,collectionFilmId:pad(2),collectionMemberChange:'add'});
await one('collection_member',{collectionId:id,collectionFilmId:pad(3),collectionMemberChange:'remove'});
await one('collection_global_exclusion',{collectionFilmId:pad(4),collectionGlobalChange:'exclude'});
const picked=[pad(0),pad(0),'film:old',pad(1),pad(2),pad(3),pad(4)];
{
 const before=rows(),shown=good(await preview(of('add',picked)));
 assert.deepEqual(rows(),before,'preview writes nothing');
 assert.deepEqual([shown.requested,shown.films,shown.changing,shown.size],[7,5,4,{before:1,after:3}]);
 assert.deepEqual(Object.fromEntries(shown.items.map(item=>[item.filmId,item.before+'>'+item.after+(item.write?'!':'')])),
  {[pad(0)]:'not_member>active!',[pad(1)]:'not_member>active!',[pad(2)]:'active>active',[pad(3)]:'excluded_local>excluded_local!',[pad(4)]:'excluded_global>excluded_global!'});
 assert.equal(shown.items[0].year,2025);
}
const news=batchEvents().length;
const confirmation=await confirm(of('add',picked));
const added=good(await run(confirmation));
assert.deepEqual([added.changedFilmIds.length,added.unchangedFilmIds,added.size,added.readback.members],[4,[pad(2)],{before:1,after:3},3]);
assert.deepEqual(batchEvents().slice(news).map(e=>[e.kind,e.change,e.count,e.collectionId]),[['batch','add',2,id]],'one Event; excluded Films are no news');
assert.equal(count('collection_exclusion'),1,'an addition lifts no exclusion');
{
 // Replay, tampering, expiry.
 const before=rows();
 assert.equal(good(await run(confirmation)).replayed,true);
 assert.equal((await run({...confirmation,ids:['x']})).error,true,'a tampered confirmation is refused');
 const {scopeKey,...dropped}=confirmation;
 assert.equal(good(await run(dropped)).replayed,true,'a dropped scopeKey is restored');
 assert.equal((await run({...confirmation,scopeKey:'{"a":1}'})).error,true);
 const late=await confirm(of('add',[pad(900)]));
 const realNow=Date.now;Date.now=()=>realNow()+3600000;
 try{assert.equal((await run(late)).data.refusal,'confirmation_expired');}finally{Date.now=realNow;}
 // A repeat after a lost reply (no executed mark) writes and announces nothing.
 const key='admin/actions/mcp/v1/'+confirmation.idempotencyKey+'.json',record=await (await env.BUCKET.get(key)).json();
 delete record.executedAt;delete record.outcome;await env.BUCKET.put(key,JSON.stringify(record));
 const again=good(await run(confirmation));
 assert.deepEqual([again.changed,again.changedFilmIds],[false,[]]);
 assert.deepEqual(rows(),before);
}

// ---- concurrent change refuses the whole list, never widens it ----
{
 const held=await confirm(of('remove',[pad(0),pad(1)]));
 await one('collection_global_exclusion',{collectionFilmId:pad(1),collectionGlobalChange:'exclude'});
 const before=rows();
 const refused=await run(held);
 assert.deepEqual([refused.data.refusal,refused.data.filmIds],['state_changed',[pad(1)]]);
 assert.deepEqual(rows(),before);
 await one('collection_global_exclusion',{collectionFilmId:pad(1),collectionGlobalChange:'restore'});
 // A merge between confirm and run.
 const moving=await confirm(of('add',[pad(10)]));
 exec(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${pad(10)}','${pad(11)}','${T}');`);
 assert.deepEqual((await run(moving)).data.filmIds,[pad(10)]);
 exec(file,'DELETE FROM film_redirect WHERE from_id=\''+pad(10)+'\';');
 // A write that wins between the run's read and its batch: the batch is rolled back whole.
 const racing=await confirm(of('add',[pad(20),pad(21)])),db=env.DB,size=rows();
 env.DB={...db,batch:async statements=>{if(statements.length>1&&statements.some(s=>/collection_manual_addition/.test(s.statement)))exec(file,`INSERT OR IGNORE INTO collection_manual_addition VALUES ('${id}','${pad(20)}','site','${T}');`);return db.batch(statements);}};
 try{assert.equal((await run(racing)).data.error,'collection_write_conflict');}finally{env.DB=db;}
 assert.deepEqual(rows(),[size[0]+1,...size.slice(1)],'only the winner was written');
}

// ---- remove, restore, global ----
{
 const news=batchEvents().length;
 const removed=await act(of('remove',[pad(0),pad(1),pad(3)]));
 assert.deepEqual([removed.changedFilmIds.length,removed.unchangedFilmIds],[2,[pad(3)]]);
 const back=await act(of('restore',[pad(0),pad(1),pad(3)]));
 assert.equal(back.changedFilmIds.length,3);
 const hidden=await act(of('exclude_global',[pad(0),pad(4)]));
 assert.deepEqual([hidden.changedFilmIds,hidden.unchangedFilmIds,hidden.size],[[pad(0)],[pad(4)],null]);
 assert.equal((await act(of('restore_global',[pad(0),pad(4)]))).changedFilmIds.length,2);
 assert.deepEqual(batchEvents().slice(news).map(e=>[e.change,e.count]),[['remove',2],['restore',3],['exclude_global',1],['restore_global',2]]);
}

// ---- a large batch: 200 and 1000 Films, measured D1 queries, one Event, milestones once ----
const measured=async(change,from,to)=>{
 const args=of(change,ids(from,to)),calls=env.DB.calls,spent=()=>({queries:calls.queries,batches:calls.batches,statements:calls.statements});
 const diff=(a,b)=>Object.fromEntries(Object.keys(a).map(k=>[k,b[k]-a[k]]));
 const a=spent(),shown=await preview(args);good(shown);
 const b=spent(),asked=await confirmRaw(args);
 const c=spent(),done=await run(good(asked).confirmation);good(done);
 const report={change,films:to-from,requestBytes:asked.bytes,previewBytes:shown.text.length&&Buffer.byteLength(shown.text),confirmBytes:Buffer.byteLength(asked.text),runBytes:Buffer.byteLength(done.text),preview:diff(a,b),confirm:diff(b,c),run:diff(c,spent())};
 console.log(JSON.stringify(report));
 assert.ok(report.requestBytes<64*1024&&report.confirmBytes<512*1024,'fits the MCP limits');
 // D1 allows 1000 queries an invocation; batch statements are counted one each.
 assert.ok(report.run.queries+report.run.statements<1000,'run within the D1 bound');
 return done.data;
};
for(const [from,to] of [[100,300]]){
 const news=events().length,out=await measured('add',from,to);
 assert.equal(out.changedFilmIds.length,200);
 assert.deepEqual(events().slice(news).map(e=>e.kind),['batch']);
}
assert.equal((await measured('add',0,TOTAL)).size.after>=990,true);
assert.equal(count('collection_baseline_member'),Number((await tool('collection_get',{id})).data.members),'the baseline is the final composition');
assert.equal((await measured('exclude_global',0,TOTAL)).changedFilmIds.length>=999,true);
// ---- milestones: evaluated once, after the final composition ----
{
 const made=await one('collection_create',{collectionName:'Milestones'});
 const other=sql(file,"SELECT id FROM collection WHERE name='Milestones'")[0].id;
 assert.ok(made);
 for(const n of [500,501])exec(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,observation_id,source_key,rev,updated_at) VALUES ('${pad(n)}','watched',1,'${T}','owner','${String(n).padStart(64,'0')}','k-${n}',1,'${T}');`);
 await act(of('restore_global',ids(500,503)));
 await act(of('add',ids(500,503),{collectionId:other}));
 const news=events().length;
 await act(of('remove',[pad(502)],{collectionId:other}));
 assert.deepEqual(events().slice(news).map(e=>e.kind+(e.cause?':'+e.cause:'')),['batch','completed:composition']);
}
console.log('collections-batch: ok');
