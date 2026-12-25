// AIR-1091: the channel, Catalog Enrichment, identity-work and lid re-check actions of admin_preview / admin_execute. Built production bundle, real schema (every migration). For every action: the
// preview writes nothing; the run has the effect of the browser route of the same action on a twin database; stale, forged, expired and unauthorised calls change nothing; replays write nothing.
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {loadBundle,Probe,TEAM,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf} from './schema-template.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {markerSql} from './personal-facts-support.mjs';
import {EMPTY_MANIFEST_SQL} from './reservation-guard-fixture.mjs';
import * as EpgChannel from '../src/epg-channel-d1.js';
import {admitVerifiedLidOnly} from '../src/letterboxd-admission-d1.js';
import {lidOnlyProofDigest} from '../src/domain/letterboxd-lid-only-digest.js';

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt(),adminJwt=await probe.token();
const ADMIN_AUD=JSON.parse(Buffer.from(adminJwt.split('.')[1],'base64url').toString()).aud[0];
const MIGRATIONS=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-mcp-settings-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const T='2026-11-26T10:00:00.000Z',LID_AT='2026-11-27T09:00:00.000Z',EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const writerChange=(kind,from,to,generation)=>`INSERT INTO identity_evidence_writer_change (writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,drain_evidence,break_from,recorded_at) VALUES ('lid_tmdb_attach','${kind}','${from}','${to}',${generation},'test','v1','https://trello.com/c/x',${kind==='drain_complete'?"'drained'":'NULL'},NULL,'${LID_AT}');`;

let worlds=0;
function world(){
 const file=path.join(root,'w'+(worlds++)+'.sqlite');migratedCopyOf(file,MIGRATIONS);
 sql(file,STAGE_A_OPEN_SQL+markerSql('B')+markerSql('C')+EMPTY_MANIFEST_SQL+`UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${T}');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','${T}');
UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}';
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:a',2,NULL,'A','${T}');DELETE FROM enrichment_signal WHERE kind='present';
INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;
INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,failures,due_since,updated_at) VALUES ('film:a','core','tmdb',0,'needs_attention','x',3,'${T}','${T}');
INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at,film_json) VALUES ('film:a','film','*',0,'active','${T}','${T}','{}');
INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,last_reason,updated_at) VALUES ('Leg1','x',1,'terminal',6,'not_found','t-Leg1');`);
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_API_READ_ACCESS_TOKEN:'fixture-token'};
 return {file,env};
}
// The offline source of the lid re-check: boxd.it answers 404 for every lid; TMDB and Letterboxd are never reached.
const probeFetch=globalThis.fetch;let sourceCalls=0;
globalThis.fetch=async(input,init)=>{const url=String(input?.url??input);if(/boxd\.it|letterboxd\.com|themoviedb/.test(url)){sourceCalls++;return new Response('',{status:404});}return probeFetch(input,init);};

const rpc=async(env,name,args,{token=jwt}={})=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25',...(token?{'Cf-Access-Jwt-Assertion':token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:args}:{}})}),env,{waitUntil(){}});
 return {status:response.status,body:await response.json().catch(()=>null)};
};
const tool=async(env,name,args)=>{const {body}=await rpc(env,name,args);assert.ok(body?.result,JSON.stringify(body));return {error:body.result.isError===true,data:body.result.structuredContent??null,text:body.result.content?.[0]?.text};};
let keys=0;const idem=()=>'mcp-key-'+String(++keys).padStart(12,'0');
const preview=async(env,args)=>{const result=await unchanged(env,()=>tool(env,'admin_preview',args));assert.equal(result.error,false,JSON.stringify(result));return result.data;};
const confirm=(env,action,args)=>tool(env,'admin_execute',{action,step:'confirm',idempotencyKey:idem(),...args});
const run=(env,action,confirmation)=>tool(env,'admin_execute',{action,step:'run',confirmation});
const TABLES=['epg_channel','epg_channel_category','catalog_enrichment_control','catalog_enrichment_state','projection_run','watchlist_admission_pending','ratings_document','lid_recheck_intent'];
const present=file=>new Set(rows(file,"SELECT name FROM sqlite_master WHERE type='table'").map(row=>row.name));
const image=env=>{const file=env.file,names=present(file);return JSON.stringify(TABLES.filter(name=>names.has(name)).map(name=>[name,rows(file,'SELECT * FROM '+name)]));};
const worldOf=()=>{const made=world();made.env.file=made.file;return made;};
async function unchanged(env,work){const before=image(env),result=await work();assert.equal(image(env),before,'nothing may be written: '+JSON.stringify(result.data??result.text));return result;}
const refused=async(env,work,refusal)=>{const result=await unchanged(env,work);assert.equal(result.error,true,JSON.stringify(result));assert.equal(result.data?.refusal??result.data?.error,refusal,JSON.stringify(result));};
const done=async(env,action,args)=>{
 const before=image(env),issued=await confirm(env,action,args);
 assert.equal(issued.error,false,action+' confirm: '+JSON.stringify(issued));assert.equal(image(env),before,'a confirmation writes no domain row');
 const result=await run(env,action,issued.data.confirmation);
 assert.equal(result.error,false,action+' run: '+JSON.stringify(result));
 return {result,confirmation:issued.data.confirmation};
};
const later=async work=>{const Real=Date,now=Real.now();globalThis.Date=class extends Real{constructor(...args){super(...(args.length?args:[now+11*60000]));}static now(){return now+11*60000;}};try{return await work();}finally{globalThis.Date=Real;}};
const browser=async(env,path_,action,body)=>{const response=await bundle.worker.fetch(new Request(SITE+path_,{method:'POST',headers:{Origin:SITE,'Content-Type':'application/json','X-IPTV-Admin-Action':action,'Cf-Access-Jwt-Assertion':adminJwt},body:JSON.stringify(body)}),env,{waitUntil(){}});const answer=await response.json();assert.equal(response.status,200,path_+' '+JSON.stringify(answer));return answer;};
// Twin comparison without clocks, tokens and request ids.
const comparable=(env,table)=>rows(env.file,'SELECT * FROM '+table).map(row=>JSON.stringify(row,(key,value)=>/(_at|At)$/.test(key)?undefined:typeof value==='string'?value.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,'T').replace(/"ownerRetry":"[^"]+"/g,'"ownerRetry":"x"').replace(/"etag":"[^"]+"/g,'"etag":"x"'):value)).sort();
const parity=(a,b,tables)=>{for(const table of tables)assert.deepEqual(comparable(a,table),comparable(b,table),'browser parity of '+table);};

const mcp=worldOf(),web=worldOf();
const env=mcp.env;

// Publication and authorization.
const listed=(await rpc(env,null)).body.result.tools;
const actions=listed.find(entry=>entry.name==='admin_execute').inputSchema.properties.action.enum;
const MINE=['catalog_enrichment_control','catalog_enrichment_retry','channel_category','channel_import','channel_override','identity_work_owner_action','letterboxd_lid_recheck','person_enrichment_executor'];
for(const name of MINE)assert.ok(actions.includes(name),name);
for(const token of [null,await probe.token(),await probe.token({aud:[AUD],email:'intruder@example.test'})]){
 const before=image(env),{status}=await rpc(env,'admin_execute',{action:'catalog_enrichment_control',step:'confirm',idempotencyKey:'mcp-unauthorised-0001',enrichmentControl:'pause',expectedRevision:2},{token});
 assert.ok([401,403].includes(status));assert.equal(image(env),before);
}

// ---- channels ----
const playlist={groups:[{name:'Кино',policy:'discover'},{name:'Спорт',policy:'deny_all'}],entries:[{sourceId:'tvg_101',name:'Кинопоказ',group:'Кино'},{sourceId:'tvg_102',name:'Футбол',group:'Спорт'}]};
const SHA='a'.repeat(64);
const first=await preview(env,{action:'channel_import',...playlist});assert.equal(first.writes,false,JSON.stringify(first));
await refused(env,()=>confirm(env,'channel_import',{...playlist,sourceSha256:SHA,expectedRevision:7}),'stale_revision');
assert.match((await tool(env,'admin_preview',{action:'channel_import',...playlist,url:'x'})).text,/accepts only/);
const unsafe=await unchanged(env,()=>confirm(env,'channel_import',{groups:playlist.groups,entries:[{sourceId:'tvg_1',name:'x',group:'Кино',url:'http://secret'}],sourceSha256:SHA,expectedRevision:0}));
assert.equal(unsafe.data.error,'invalid_import');assert.equal(unsafe.data.confirmation,undefined,'a stream URL field gets no confirmation');
const imported=await done(env,'channel_import',{...playlist,sourceSha256:SHA,expectedRevision:0});
assert.equal(imported.result.data.receipt.channels,2);assert.equal(imported.result.data.readback.channels,2);
assert.equal((await unchanged(env,()=>run(env,'channel_import',imported.confirmation))).data.idempotent,true);
assert.equal((await later(()=>unchanged(env,()=>run(env,'channel_import',imported.confirmation)))).data.idempotent,true,'a lost reply is answered after the expiry too');
await browser(web.env,'/api/admin/channels/import','epg_channel_admin',{...playlist,sourceSha256:SHA,expectedRevision:0,requestId:'web-request-1',confirm:true});
const [channelId,otherId]=rows(mcp.file,'SELECT channel_id FROM epg_channel ORDER BY channel_id').map(row=>row.channel_id);
const both=value=>[channelId,otherId].map(id=>({channelId:id,value}));
const revisionOf=()=>Number(rows(mcp.file,'SELECT revision FROM epg_channel_revision')[0].revision);
const overrides=()=>rows(mcp.file,'SELECT override_policy FROM epg_channel ORDER BY channel_id').map(row=>row.override_policy);
const seen=await preview(env,{action:'channel_override',channelIds:[otherId,channelId]});
assert.deepEqual([seen.revision,seen.channels.map(channel=>channel.channelId)],[1,[otherId,channelId]],'the state of every listed channel in the requested order');
await refused(env,()=>tool(env,'admin_preview',{action:'channel_override',channelIds:[channelId,'ch999']}),'unknown_channel');
await refused(env,()=>tool(env,'admin_preview',{action:'channel_override',channelIds:[channelId,channelId]}),'duplicate_channel');
assert.match((await tool(env,'admin_preview',{action:'channel_override',channelId})).text,/accepts only action, /,'the single-channel form is retired');
assert.match((await confirm(env,'channel_override',{channelId,policy:'deny_all',expectedRevision:1})).text,/accepts only/);
// One bad entry refuses the whole list: no confirmation, nothing written.
const rejects=(changes,refusal,extra={})=>refused(env,()=>confirm(env,'channel_override',{changes,expectedRevision:1,...extra}),refusal);
await rejects([...both('deny_all'),{channelId:'ch999',value:'deny_all'}],'unknown_channel');
await rejects([...both('deny_all'),{channelId,value:'discover'}],'duplicate_channel');
await rejects([{channelId,value:'deny_all'},{channelId:otherId,value:'allow'}],'invalid_policy');
await rejects([{channelId,value:'deny_all',policy:'discover'}],'invalid_change');
await rejects([{channelId:'tvg_101',value:'deny_all'}],'invalid_change');
await rejects(both('deny_all'),'invalid_note',{note:'http://secret.example/token'});
await refused(env,()=>confirm(env,'channel_override',{changes:both('deny_all'),expectedRevision:7}),'stale_revision');
assert.match((await confirm(env,'channel_override',{changes:[],expectedRevision:1})).text,/out of bounds/);
assert.match((await confirm(env,'channel_override',{changes:Array.from({length:201},(_,i)=>({channelId:'ch'+(1000+i),value:'discover'})),expectedRevision:1})).text,/out of bounds/);
await refused(env,()=>confirm(env,'channel_category',{changes:[{channelId,value:seen.categories[0].key},{channelId:otherId,value:'ghost'}],expectedRevision:1}),'unknown_category');

const never=(await confirm(env,'channel_override',{changes:both('known_only'),expectedRevision:seen.revision})).data.confirmation;
await later(()=>refused(env,()=>run(env,'channel_override',never),'confirmation_expired'));
await refused(env,()=>run(env,'channel_override',{...never,expiresAt:'2099-01-01T00:00:00.000Z'}),'confirmation_mismatch');
await refused(env,()=>run(env,'channel_category',never),'confirmation_mismatch');

// Atomicity on the real schema: the second channel cannot be written, so neither is and the revision stays.
const atomic=(await confirm(env,'channel_override',{changes:both('deny_all'),note:'n',expectedRevision:1})).data.confirmation;
sql(mcp.file,`CREATE TRIGGER test_refuse BEFORE UPDATE OF override_policy ON epg_channel WHEN NEW.channel_id='${otherId}' BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: test'); END;`);
await refused(env,()=>run(env,'channel_override',atomic),'stale_revision');
assert.deepEqual([revisionOf(),overrides()],[1,[null,null]]);
sql(mcp.file,'DROP TRIGGER test_refuse;');
// A row that is silently not updated fails the count fence too.
sql(mcp.file,`CREATE TRIGGER test_skip BEFORE UPDATE OF override_policy ON epg_channel WHEN NEW.channel_id='${otherId}' BEGIN SELECT RAISE(IGNORE); END;`);
await refused(env,()=>run(env,'channel_override',atomic),'stale_revision');
assert.deepEqual([revisionOf(),overrides()],[1,[null,null]]);
sql(mcp.file,'DROP TRIGGER test_skip;');

const overridden=await done(env,'channel_override',{changes:both('deny_all'),note:'n',expectedRevision:1});
assert.deepEqual([overridden.result.data.revision,overridden.result.data.changedChannelIds,overridden.result.data.unchangedChannelIds],[2,[channelId,otherId],[]],'one revision for the whole list');
assert.deepEqual(overridden.result.data.readback.channels.map(channel=>channel.overridePolicy),['deny_all','deny_all']);
const repeated=await unchanged(env,()=>run(env,'channel_override',overridden.confirmation));
assert.deepEqual([repeated.data.idempotent,repeated.data.revision,repeated.data.unchangedChannelIds],[true,2,[channelId,otherId]]);
assert.equal((await later(()=>unchanged(env,()=>run(env,'channel_override',overridden.confirmation)))).data.idempotent,true);
// The writer's compare-and-swap: the earlier confirmation was issued on a revision that has moved.
await refused(env,()=>run(env,'channel_override',never),'stale_revision');

// Unchanged entries are reported and not rewritten.
const mixed=(await confirm(env,'channel_override',{changes:[{channelId,value:'deny_all'},{channelId:otherId,value:'discover'}],note:'n',expectedRevision:2})).data;
assert.deepEqual([mixed.preview.changedChannelIds,mixed.preview.unchangedChannelIds],[[otherId],[channelId]]);
const applied=await run(env,'channel_override',mixed.confirmation);
assert.deepEqual([applied.data.revision,applied.data.changedChannelIds,applied.data.unchangedChannelIds],[3,[otherId],[channelId]]);
assert.deepEqual(rows(mcp.file,'SELECT revision FROM epg_channel ORDER BY channel_id').map(row=>row.revision),[2,3]);

const category=seen.categories[0].key;
const categorized=await done(env,'channel_category',{changes:both(category),expectedRevision:3});
assert.deepEqual([categorized.result.data.revision,categorized.result.data.readback.channels.map(channel=>channel.ownerCategory)],[4,[category,category]]);
for(const [index,[path_,body]] of [['override',{channelId,policy:'deny_all',note:'n'}],['override',{channelId:otherId,policy:'deny_all',note:'n'}],['override',{channelId:otherId,policy:'discover',note:'n'}],
 ['category',{channelId,categoryKey:category}],['category',{channelId:otherId,categoryKey:category}]].entries())
 await browser(web.env,'/api/admin/channels/'+path_,'epg_channel_admin',{...body,expectedRevision:index+1,requestId:'web-request-'+(10+index),confirm:true});
// Revisions differ (one per list here, one per channel in the browser); every owner decision is the same.
const decisions=side=>rows(side.file,'SELECT channel_id,override_policy,override_note,owner_category_key,owner_category_note FROM epg_channel ORDER BY channel_id');
assert.deepEqual(decisions(mcp),decisions(web),'browser parity of epg_channel');
parity(mcp.env,web.env,['epg_channel_category']);
const cleared=await done(env,'channel_override',{changes:both(''),expectedRevision:4});
assert.deepEqual([cleared.result.data.revision,cleared.result.data.readback.channels.map(channel=>channel.overridePolicy)],[5,[null,null]]);

// Notes: each channel has its own. An omitted note keeps each, a string replaces, "" clears; a cleared value drops its note.
{
 const notes=column=>rows(mcp.file,`SELECT ${column} AS note FROM epg_channel ORDER BY channel_id`).map(row=>row.note);
 const listed=values=>[channelId,otherId].map((id,i)=>({channelId:id,value:values[i]}));
 for(const [action,column,first,second] of [['channel_override','override_note','deny_all','known_only'],['channel_category','owner_category_note',category,seen.categories[1].key]]){
  let revision=revisionOf();
  const apply=async(changes,extra={})=>{const out=await done(env,action,{changes,...extra,expectedRevision:revision});revision=out.result.data.revision;return out;};
  await apply([{channelId,value:first}],{note:'one'});
  await apply([{channelId:otherId,value:first}],{note:'two'});
  const kept=await apply(listed([second,second]));
  assert.deepEqual([notes(column),'note' in kept.result.data.receipt],[['one','two'],false]);
  const again=await unchanged(env,()=>run(env,action,kept.confirmation));
  assert.deepEqual([again.data.idempotent,again.data.revision],[true,revision]);
  const same=(await confirm(env,action,{changes:listed([second,second]),expectedRevision:revision})).data;
  assert.deepEqual(same.preview.changedChannelIds,[],'differing notes do not make an entry pending when note is omitted');
  await refused(env,()=>confirm(env,action,{changes:[...listed([first,first]),{channelId:'ch999',value:first}],expectedRevision:revision}),'unknown_channel');
  assert.deepEqual(notes(column),['one','two']);
  await apply(listed([second,second]),{note:'all'});
  assert.deepEqual(notes(column),['all','all']);
  await apply(listed([second,second]),{note:''});
  assert.deepEqual(notes(column),[null,null]);
  await apply(listed([second,second]),{note:'n'});
  await apply(listed(['',first]));
  assert.deepEqual(notes(column),[null,'n']);
  await apply(listed(['','']),{note:'ignored'});
  assert.deepEqual(notes(column),[null,null]);
 }
}

// The worst case of a channel list: 200 channels, 100 categories, long Cyrillic names and notes of both kinds at their maximum. A write must never look failed
// because its answer is over the 512 KiB cap.
{
 const big=worldOf(),ru=(length,tail='')=>'я'.repeat(length-tail.length)+tail;
 const groups=Array.from({length:100},(_,i)=>({name:ru(100,String(1000+i)),policy:'discover'}));
 const ids=Array.from({length:200},(_,i)=>'ch'+(2000+i));
 const plan=EpgChannel.planImport({groups,entries:ids.map((id,i)=>({sourceId:'tvg_'+id.slice(2),name:ru(200,id),group:groups[i%100].name}))});
 assert.equal((await EpgChannel.commitImport(big.env.DB,{expectedRevision:0,sourceSha256:SHA,plan,now:T})).ok,true);
 const note=ru(500),key=EpgChannel.categoryKeyOf(groups[0].name);
 const setAll=(revision,kind,value)=>EpgChannel.setDecisions(big.env.DB,{expectedRevision:revision,kind,changes:ids.map(channelId=>({channelId,value})),note,now:T});
 assert.equal((await setAll(1,'override','deny_all')).ok,true);assert.equal((await setAll(2,'category',key)).ok,true);
 const fits=answer=>{assert.equal(answer.error,false,answer.text?.slice(0,300));const bytes=Buffer.byteLength(answer.text);assert.ok(bytes<400*1024,'answer of '+bytes+' bytes');return answer.data;};
 let revision=3;
 for(const [action,value] of [['channel_override','known_only'],['channel_category',EpgChannel.categoryKeyOf(groups[1].name)]]){
  fits(await tool(big.env,'admin_preview',{action,channelIds:ids}));
  const issued=fits(await confirm(big.env,action,{changes:ids.map(channelId=>({channelId,value})),note:ru(500,'2'),expectedRevision:revision}));
  const written=fits(await run(big.env,action,issued.confirmation));
  assert.deepEqual([written.revision,written.changedChannelIds.length,written.readback.channels.length],[++revision,200,200]);
 }
}

// ---- Catalog Enrichment ----
const control=(await preview(env,{action:'catalog_enrichment_control'})).control;
assert.equal(control.state,'active');
await refused(env,()=>confirm(env,'catalog_enrichment_control',{enrichmentControl:'pause',expectedRevision:control.revision+1}),'stale_revision');
const stalePause=(await confirm(env,'catalog_enrichment_control',{enrichmentControl:'pause',expectedRevision:control.revision})).data.confirmation;
const paused=await done(env,'catalog_enrichment_control',{enrichmentControl:'pause',expectedRevision:control.revision});
assert.equal(paused.result.data.readback.control.state,'paused');
assert.equal((await unchanged(env,()=>run(env,'catalog_enrichment_control',paused.confirmation))).data.replayed,true);
assert.equal((await unchanged(env,()=>run(env,'catalog_enrichment_control',stalePause))).error,true,'the writer compare-and-swap refuses the moved revision');
await browser(web.env,'/api/admin/settings/catalog-enrichment','catalog_enrichment_settings',{action:'pause',expectedRevision:2,requestId:'web-request-5'});

const failed=await preview(env,{action:'catalog_enrichment_retry',enrichmentFilmId:'film:a'});
const expectedRows=failed.rows.map(({reason,...row})=>row);
await refused(env,()=>confirm(env,'catalog_enrichment_retry',{enrichmentFilmId:'film:a',enrichmentRows:[{...expectedRows[0],updatedAt:'2026-01-01T00:00:00.000Z'}]}),'stale_rows');
const retried=await done(env,'catalog_enrichment_retry',{enrichmentFilmId:'film:a',enrichmentRows:expectedRows});
assert.equal(retried.result.data.outcome,'applied');
assert.equal((await unchanged(env,()=>run(env,'catalog_enrichment_retry',retried.confirmation))).data.replayed,true);
await browser(web.env,'/api/admin/settings/catalog-enrichment','catalog_enrichment_settings',{action:'retry',filmId:'film:a',expectedRows,requestId:'web-request-6'});

assert.equal((await preview(env,{action:'person_enrichment_executor'})).personExecutor.selected,false);
const idle=(await confirm(env,'person_enrichment_executor',{personExecutor:'off'})).data.confirmation;
const switched=await done(env,'person_enrichment_executor',{personExecutor:'on'});
assert.equal(switched.result.data.executor,true);
// The selection moved after the confirmation: the compare-and-swap refuses, nothing is written.
await refused(env,()=>run(env,'person_enrichment_executor',idle),'record_changed');
await browser(web.env,'/api/admin/settings/catalog-enrichment','catalog_enrichment_settings',{action:'person_executor_on',requestId:'web-request-7'});
assert.equal(rows(mcp.file,"SELECT outcome FROM projection_run WHERE projection='person_enrichment_executor'")[0].outcome,rows(web.file,"SELECT outcome FROM projection_run WHERE projection='person_enrichment_executor'")[0].outcome);
parity(mcp.env,web.env,['catalog_enrichment_control','catalog_enrichment_state']);

// ---- identity-work owner action ----
const checked=await preview(env,{action:'identity_work_owner_action',lane:'watchlist_admission',lids:['Leg1']});
assert.equal(checked.version,null);
const ledgerRows=checked.rows.map(({lid,state,attempts,updatedAt})=>({lid,state,attempts,updatedAt}));
const decision={lane:'watchlist_admission',lids:['Leg1'],ownerDecision:'requeue',why:'transport exhausted',ledgerRows};
await refused(env,()=>confirm(env,'identity_work_owner_action',{...decision,checkVersion:'stale'}),'stale_revision');
const requeued=await done(env,'identity_work_owner_action',decision);
assert.equal(requeued.result.data.committed,true);assert.equal(requeued.result.data.readback.rows[0].state,'pending');
assert.equal((await unchanged(env,()=>run(env,'identity_work_owner_action',requeued.confirmation))).data.replayed,true);
await browser(web.env,'/api/admin/identity-work/owner-action','letterboxd_check_owner_action',{action:'requeue',lane:'watchlist_admission',lids:['Leg1'],why:'transport exhausted',rows:ledgerRows,version:null});
parity(mcp.env,web.env,['watchlist_admission_pending']);

// ---- lid re-check ----
await refused(env,()=>tool(env,'admin_preview',{action:'letterboxd_lid_recheck',lid:'Ab1'}),'evidence_writer_inactive');
for(const made of [mcp,web]){
 sql(made.file,writerChange('activate','off','pending',1)+writerChange('drain_complete','pending','on',2));
 const proof={proofVersion:1,lid:'Ab1',finalUrl:'https://letterboxd.com/film/some-short-1999/',slug:'some-short-1999',canonicalPath:'/film/some-short-1999/',shortlink:'Ab1',typeMarker:'video.movie',idBlockOutcome:'absent',completenessOutcome:'complete',title:'Some Short',year:1999,redirectStatus:301,pageStatus:200,checkedAt:'2026-11-25T11:59:00.000Z'};
 proof.proofDigest=await lidOnlyProofDigest(proof);
 const minted=await admitVerifiedLidOnly({DB:made.env.DB},{lid:'Ab1',route:'watchlist_admission',reacquire:async()=>({ok:true,proof,links:{fence:{key:'letterboxd/facts/links.json',flipped:true},tmdbAlias:null}})});
 assert.equal(minted.outcome,'admitted_lid_only',JSON.stringify(minted));
}
assert.equal((await preview(env,{action:'letterboxd_lid_recheck',lid:'Ab1'})).outcome,'attachable');
await refused(env,()=>confirm(env,'letterboxd_lid_recheck',{lid:'Nope'}),'not_eligible');
const unrun=(await confirm(env,'letterboxd_lid_recheck',{lid:'Ab1'})).data.confirmation;
assert.equal(sourceCalls,0,'preview and confirm ask no source');
await later(()=>refused(env,()=>run(env,'letterboxd_lid_recheck',unrun),'confirmation_expired'));
const rechecked=await done(env,'letterboxd_lid_recheck',{lid:'Ab1'});
assert.equal(rechecked.result.data.requestId,rechecked.confirmation.idempotencyKey);
const viaWeb=await browser(web.env,'/api/admin/letterboxd/lid-recheck','letterboxd_lid_recheck',{lid:'Ab1',requestId:'web-request-8'});
assert.equal(rechecked.result.data.outcome,viaWeb.outcome,JSON.stringify([rechecked.result.data,viaWeb]));
const calls=sourceCalls,replay=await unchanged(env,()=>run(env,'letterboxd_lid_recheck',rechecked.confirmation));
if(rechecked.result.data.terminal){assert.equal(replay.error,false);assert.equal(sourceCalls,calls,'a settled request asks no source again');}

probe.restore();
console.log('MCP channel, settings, identity and lid actions: '+MINE.length+' capabilities; browser parity; stale, expired, forged and unauthorised calls change nothing; replays write nothing');
