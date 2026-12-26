// The status footer honours the owner's pause of background work (ADR 0303, ADR 0302 decision 3): GET /api/enrichment/footer/status over the real Worker, the real
// pause module and the REAL migrated D1 schema (no Cloudflare, no network), painted by the real footer renderers of both pages.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain} from './ratings-harness.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';

const T0=Date.parse('2026-12-21T12:00:00.000Z'),at=new Date(T0).toISOString();
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const base=migrated();
let copies=0;
async function footer({paused=[],broken=false}={}){
 const file=base.replace(/\.sqlite$/,'-bp'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 for(const name of paused)exec(file,`INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES ('${name}',1,1,'${at}','owner');`);
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/background-pause.js','BackgroundPause'),ctx);
 ctx.fetch=async()=>new Response('',{status:200});
 const statements=[];
 const env=baseEnv(bucket,{DB:d1Standin(file,{onQuery:async text=>{statements.push(text);if(broken&&text.includes('background_pause'))throw new Error('D1_ERROR: overloaded');},onBatch:async()=>{throw new Error('the footer GET must not batch-write');}})});
 const read=async query=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/footer/status'+query),env);assert.equal(response.status,200);return plain(await response.json());};
 return {body:await read('?part=state'),read,statements,ctx};
}

// The two footer renderers: the programme page (public/app.js) and the admin pages (public/status-footer.js).
const ui=source=>{const context=vm.createContext({Date,Intl,URL,Set,Map,document:{querySelector:()=>null,body:null}});vm.runInContext(source,context);return context;};
const app=ui(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''));
const admin=ui(fs.readFileSync('public/status-footer.js','utf8').replace(/^\(\(\) => \{$/m,'').replace(/^\}\)\(\);\s*$/m,''));
function view(body){
 const run=context=>{context.payload=body;context.now=T0;return JSON.parse(vm.runInContext('JSON.stringify(footerView({state:payload},now))',context));};
 const page=run(app);assert.deepEqual(run(admin),page,'both pages read the same answer the same way');return page;
}

const PAUSABLE={letterboxd:['letterboxd_watchlist','letterboxd_ratings'],epg:['epg'],discovery:['resolver'],producer:['canonical_producer'],people:['person_enrichment'],enrichment:['catalog_enrichment'],posters:['posters'],predictions:['predictions']};
const held=body=>body.integrations.sources.filter(item=>item.paused).map(item=>item.id).sort();

const free=await footer();
assert.deepEqual(held(free.body),[]);
const present=free.body.integrations.sources.map(item=>item.id);
for(const id of ['letterboxd_watchlist','letterboxd_ratings','epg','resolver','predictions'])assert.ok(present.includes(id),id+' is a footer source of this world');
assert.equal(free.statements.filter(text=>text.includes('background_pause')).length,1,'one bounded pause read per state part');
{const before=free.statements.length;await free.read('?part=index');await free.read('?part=recognition');
 assert.deepEqual(free.statements.slice(before).filter(text=>text.includes('background_pause')),[],'the other parts read no pause');}

// Each process marks exactly its own rows.
for(const [process,ids] of Object.entries(PAUSABLE).filter(([name])=>name!=='enrichment')){
 const {body}=await footer({paused:[process]});
 const expected=ids.filter(id=>present.includes(id)&&free.body.integrations.sources.find(item=>item.id===id).state!=='off').sort();
 assert.deepEqual(held(body),expected,process);
 for(const source of body.integrations.sources.filter(item=>item.paused)){
  if(source.state==='off')assert.deepEqual([source.state,source.code],['off','background_paused'],process);
  assert.equal(source.nextAttemptAt,undefined,process);
 }
 assert.equal(body.integrations.stoppedAll,undefined);
 const painted=view(body);
 assert.notEqual(painted.line?.text,'Всё работает',process);
 for(const card of painted.cards.filter(item=>item.paused)){assert.equal(card.level,'off',process);assert.match(card.problem,/на паузе/);assert.equal(card.next,null,process);assert.doesNotMatch(card.left,/очередь пуста/,process);}
}
// Notifications have no footer row.
assert.deepEqual(held((await footer({paused:['notifications']})).body),[]);

// «Остановить всё фоновое»: every process row, and the line says it.
{const {body}=await footer({paused:['all']});
 assert.equal(body.integrations.stoppedAll,true);
 for(const source of body.integrations.sources.filter(item=>item.id!=='metadata'&&['healthy','running','waiting'].includes(item.state)))assert.fail(source.id+' is '+source.state);
 assert.deepEqual(body.schedule,{});
 assert.equal(view(body).line.text,'Всё фоновое остановлено');
}
// An unread pause is unknown, never healthy; the rest of the footer still answers.
{const {body}=await footer({broken:true});
 assert.ok(body.degraded.includes('background_pause'));
 assert.deepEqual(body.integrations.sources.filter(item=>item.id!=='metadata'&&['healthy','running','waiting'].includes(item.state)),[]);
 assert.deepEqual(body.schedule,{});
 assert.notEqual(view(body).line.text,'Всё работает');
}
// The whole mapping and the schedule filter on fixed rows: every source exists here, so no case passes by absence.
{const call=(name,...args)=>{free.ctx.args=args;return plain(vm.runInContext(name+'(...args)',free.ctx));};
 const ids=Object.values(PAUSABLE).flat(),rows=state=>({aggregate:'healthy',attentionCount:0,failedCount:0,sources:ids.map(id=>({id,state,code:'own_code',nextAttemptAt:at}))});
 const read=names=>({available:true,rows:Object.fromEntries(names.map(name=>[name,{paused:true}]))});
 const keys=['watchlist','ratings','epg','resolver','producer','metadata','posters'],next=Object.fromEntries(keys.map(key=>[key,at]));
 const DROPPED={letterboxd:['watchlist','ratings'],epg:['epg','producer'],discovery:['resolver'],producer:['producer'],people:['metadata'],enrichment:[],posters:['posters'],predictions:[],notifications:[],all:keys};
 for(const process of Object.keys(DROPPED)){
  const expected=(process==='all'?ids:PAUSABLE[process]??[]).slice().sort();
  for(const state of ['healthy','running','waiting','failed','degraded','stale','unknown','off']){
   const out=call('footerPausedIntegrations',rows(state),read([process]));
   assert.deepEqual(out.sources.filter(item=>item.paused).map(item=>item.id).sort(),state==='off'?[]:expected,process+' '+state);
   for(const source of out.sources.filter(item=>item.paused)){
    assert.deepEqual([source.state,source.code],['healthy','running','waiting'].includes(state)?['off','background_paused']:[state,'own_code'],process+' '+state);
    assert.equal(source.nextAttemptAt,undefined);
   }
   if(['failed','degraded','stale','unknown'].includes(state)){assert.equal(out.attentionCount,ids.length,process+' '+state);assert.notEqual(out.aggregate,'healthy');}
  }
  // `enrichment` has no row of its own: only «stop all» holds it.
  if(process!=='enrichment'){const sources=call('footerPausedIntegrations',rows('healthy'),read([process])).sources.map(({nextAttemptAt:_n,...row})=>row);
   assert.deepEqual(Object.keys(call('footerPausedSchedule',next,read([process]),sources)).sort(),keys.filter(key=>!DROPPED[process].includes(key)).sort(),'schedule '+process);}
 }
 assert.deepEqual(call('footerPausedSchedule',next,null,[]),{});
 // The Producer keeps its own retry time when only the programme is held.
 assert.ok(call('footerPausedSchedule',next,read(['epg']),[{id:'canonical_producer',nextAttemptAt:at}]).producer);
 const broken=call('footerPausedIntegrations',rows('degraded'),read(['all']));
 const painted=view({integrations:broken});
 assert.ok(painted.cards.every(card=>card.level==='warn'&&/на паузе/.test(card.problem)),'a paused broken card is not calm');
 assert.match(painted.line.extra,/требуют внимания/);
}
// The words and the grouping of the line, on fixed rows.
{const row=(id,extra={})=>({id,state:'healthy',code:'ok',lastSuccessAt:null,lastFailureAt:null,...extra}),paused={state:'off',code:'background_paused',paused:true};
 const line=sources=>view({integrations:{sources}}).line;
 assert.equal(line([row('posters',paused),row('epg')]).text,'Постеры: на паузе');
 assert.equal(line([row('posters',paused),row('letterboxd_watchlist',paused),row('epg')]).text,'На паузе: Watchlist, Постеры');
 assert.equal(line([row('epg'),row('canonical_producer',{...paused,coverage:3})]).text,'Каталог: на паузе','open coverage does not hide the pause');
 assert.equal(line([row('person_enrichment',paused),row('catalog_enrichment')]).text,'Метаданные: персоны: на паузе');
 assert.equal(line([row('person_enrichment',paused),row('catalog_enrichment',{state:'degraded',code:'enrichment_attention'})]).text,'Метаданные: дозаполнение фильмов требует внимания · персоны: на паузе');
 assert.equal(line([row('epg',{state:'failed',code:'epg_http',paused:true})]).text,'Программа: загрузка программы не удалась · на паузе','a failure is not hidden by the pause');
}
// The built Worker bundles the module the footer path calls, ahead of it.
{const bundle=fs.readFileSync(workerBundle().index,'utf8');
 assert.ok(bundle.indexOf('const BackgroundPause=')>=0&&bundle.indexOf('const BackgroundPause=')<bundle.indexOf('BackgroundPause.readBackgroundPause(env)'));}
console.log('footer-background-pause: ok');
