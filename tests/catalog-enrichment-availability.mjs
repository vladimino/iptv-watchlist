// AIR-855 (ADR 0248 decisions 6 to 8 and 14, E5c): the by-film availability fact of the Catalog Enrichment priority (src/catalog-enrichment-availability.js) as the RUNNING `relevanceFacts` reads it.
// The publication is synthetic and written by the real publisher (`publishGeneration` with the E1b binding) wherever the publisher can write it, so the member keys are Letterboxd ids as in production and never `film.id`.
// Full migration chain in scratch sqlite with the D1 limits that matter to one large statement; nothing here calls Cloudflare, R2, TMDB or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {migratedCopy} from './schema-template.mjs';
import {scratchDir} from './scratch-dir.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Binding from '../src/availability-binding.js';
import * as PublishedEpg from '../src/published-epg.js';
import {availabilityPriorityFacts,AVAILABILITY_PRIORITY_PAGE} from '../src/catalog-enrichment-availability.js';
import {AVAILABILITY_COLUMNS_PROBE_SQL} from '../src/availability-reader.js';
import {dueFilms,relevanceFacts,HEAD_FIRST_SLICE} from '../src/catalog-enrichment-drain.js';
import {universalPriorityClass} from '../src/catalog-enrichment-plan.js';

const root=scratchDir('iptv-enrichment-availability-');
const AT='2026-12-20T10:00:00.000Z',LIMITS={maxBinds:100,compoundSelect:5,exprDepth:100};
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const run=(file,text,json)=>{const r=sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim();};
const exec=(file,...list)=>{run(file,list.flat().join(';\n'));};
const rows=(file,text)=>{const out=run(file,text,true);return out?JSON.parse(out):[];};
const envOf=(file,options={})=>({DB:d1Standin(file,{...LIMITS,...options})});
const base=migratedCopy(path.join(root,'base.sqlite'));
exec(base,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1","UPDATE published_epg_authority SET mode='d1',cutover='open' WHERE id=1");
// The two hooks below move the world on the columns probe of a later page, so their binding sends every probe (AIR-946: `false` opts a binding out of the shared schema facts).
const everyProbe=env=>{env.DB[Symbol.for('iptv.d1.binding')]=false;return env;};
let copies=0;
const world=()=>{const file=path.join(root,'w'+(copies++)+'.sqlite');fs.copyFileSync(base,file);return file;};

// Film n: film:n, TMDB movie n, Letterboxd Ln. The published document id is the Letterboxd id, as `sources.js` writes it.
const film=n=>'film:'+n,lid=n=>'L'+n;
const filmSql=(n,{claims=true}={})=>[`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(film(n))},1,${q(AT)})`,`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(film(n))},1,${q(AT)})`,
 ...(claims?[`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film(n))},'tmdb',${q(String(n))},1,0),(${q(film(n))},'letterboxd',${q(lid(n))},1,0)`]:[])];
const showOf=(channel,start=1000)=>({channelId:'c'+channel,channel:'C'+channel,start,end:start+100,epgTitle:'T',basis:'title_year',matchReason:null});
const docFilm=(n,shows=[showOf(n)])=>({id:lid(n),title:'T'+n,tmdbId:String(n),tmdbLink:{status:'resolved',link:{type:'movie',id:n}},shows});
let runs=0;
// A real publication of programme and Watchlist Films. `replayed` sets the ADR 0267 mark, which only a finished Discovery replay writes.
async function publish(file,programme,{watchlist=[],replayed=true}={}){
 const id='run-'+(runs++),env={...envOf(file,{maxBinds:null,compoundSelect:null,exprDepth:null}),BUCKET:new MemoryBucket(),AVAILABILITY_SOURCE_REFS:'on'};
 const doc=films=>({runId:id,updatedAt:AT,watchlistCount:watchlist.length,films});
 await PublishedEpg.publishGeneration(env,{programmeRunId:id,phase:'published',expectedProgrammeRunId:rows(file,'SELECT programme_run_id AS p FROM published_epg_authority')[0].p,programme:doc(programme),watchlist:{updatedAt:AT,films:watchlist}},{now:0,availabilityBinding:Binding});
 assert.equal(rows(file,'SELECT programme_run_id AS p FROM published_epg_authority')[0].p,id,'published and pinned');
 if(replayed)exec(file,mark(id));
 return id;
}
const mark=id=>`UPDATE published_epg_generation SET discovery_replayed_at=${q(AT)} WHERE programme_run_id=${q(id)}`;
// A Discovery slot: a show row only, never a member.
let slot=0;
const slotSql=(id,{canon=null,tmdb=null,source=null,key=null})=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,channel,basis,source_lid,source_tmdb,canonical_film_id) VALUES (${q(id)},${q(key??source??'tmdb_'+tmdb)},'d${slot++}',5000,'D','discovery',${q(source)},${q(tmdb)},${q(canon)})`;
// What the running drain reads for these Films (nothing personal: `personal` is false, so every one of them is asked), which is the fact of the module itself.
async function running(file,ids,options={}){
 const facts=await relevanceFacts(envOf(file,options),ids,{universal:true,occurrences:{state:'absent'}}),direct=await availabilityPriorityFacts(envOf(file,options),ids);
 assert.deepEqual([...direct.keys()],[...new Set(ids)],'every asked Film has an answer');
 const out={};
 for(const id of ids){
  assert.equal(facts.get(id).personal,false,id+': nothing personal in this fixture');
  assert.ok([true,false,null].includes(facts.get(id).available));
  assert.equal(facts.get(id).available,direct.get(id),id+': the drain reads the fact of the module');
  out[id.slice(5)]=facts.get(id).available;
 }
 return out;
}
const klass=available=>universalPriorityClass({personal:false,available});

// ---- 1. The same publication, written by the real publisher: what each reading says -------------------------------------------------------------------------------------------------------------------------
{
 const file=world();
 exec(file,...[1,2,3,4,5,6].map(n=>filmSql(n)));
 const id=await publish(file,[docFilm(1),docFilm(2,[])],{watchlist:[docFilm(3,[])]});
 exec(file,slotSql(id,{canon:film(4),tmdb:'4'}));
 assert.deepEqual(rows(file,'SELECT DISTINCT film_id FROM published_epg_member ORDER BY 1').map(r=>r.film_id),['L1','L2','L3'],'the publisher keys members by the published document id, never by film.id');
 assert.deepEqual(rows(file,"SELECT canonical_film_id AS c FROM published_epg_show WHERE film_id='L1'"),[{c:film(1)}],'and binds the show to the canonical Film');
 const got=await running(file,[1,2,3,4,5].map(film));
 assert.deepEqual(got,{
  1:true,    // a known show: live (ADR 0244 table, ADR 0248 decision 2). The member-keyed read this replaced answered false here
  2:false,   // a programme member without a show: membership is not an input (ADR 0248)
  3:false,   // a Watchlist member without a show: the personal fact covers it, not this one
  4:true,    // a Discovery slot, never a member (ADR 0248 decision 4)
  5:false,   // no show, complete coverage
 });
 assert.deepEqual(Object.values(got).map(klass),['live','background','background','live','background']);
 // a member row that happens to carry a canonical id changes nothing: membership is not read
 exec(file,`INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(id)},'programme',90,${q(film(1))}),(${q(id)},'programme',91,${q(film(5))})`);
 assert.deepEqual(await running(file,[film(1),film(5),film(6)]),{1:true,5:false,6:false});
 // a personal Film is live whatever this fact says; the fact is no input of eligibility
 for(const available of [true,false,null])assert.equal(universalPriorityClass({personal:true,available}),'live');
}

// ---- 2. Incomplete coverage: unknown. Unknown is live, never background ----------------------------------------------------------------------------------------------------------------
const incomplete=[
 ['an unbound row of the Film',(file,id)=>exec(file,slotSql(id,{canon:null,tmdb:'1'}))],
 ['an unbound row by its Letterboxd id',(file,id)=>exec(file,slotSql(id,{canon:null,source:lid(1)}))],
 ['a reference-less row anywhere in the run',(file,id)=>exec(file,slotSql(id,{canon:null,key:'x'}))],
 ['a stale row: bound to the Film, naming a claim it does not hold',(file,id)=>exec(file,slotSql(id,{canon:film(1),tmdb:'999'}))],
 ['a conflicting claim',(file,id)=>exec(file,slotSql(id,{canon:film(1),tmdb:'1'}),"UPDATE film_external_id SET conflicting=1 WHERE film_id='film:1'")],
 ['an untrusted claim',(file,id)=>exec(file,slotSql(id,{canon:film(1),tmdb:'1'}),"UPDATE film_external_id SET trusted=0 WHERE film_id='film:1' AND scheme='tmdb'")],
 ['a second holder of the claim',(file,id)=>exec(file,slotSql(id,{canon:film(1),tmdb:'1'}),"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:9','tmdb','1',0,0)")],
 ['a redirect cycle',(file,id)=>exec(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:1','film:9','"+AT+"'),('film:9','film:1','"+AT+"')")],
];
for(const [label,change] of incomplete){
 const file=world();exec(file,filmSql(1),filmSql(9));
 const id=await publish(file,[]);
 assert.equal((await running(file,[film(1)]))[1],false,label+': complete before the change');
 change(file,id);
 const after=(await running(file,[film(1)]))[1];
 assert.deepEqual([after,klass(after)],[null,'live'],label);
}
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 const id=await publish(file,[docFilm(1)]);
 exec(file,slotSql(id,{canon:null,tmdb:'1'}),slotSql(id,{canon:null,tmdb:'2'}));
 assert.deepEqual(await running(file,[film(1),film(2)]),{1:true,2:null},'a valid known show stays a positive fact beside an unbound row; without one the Film is unknown');
 assert.equal((await running(file,['film:none'])).none,null,'a Film that does not exist is unknown, not a Film without shows');
}

// ---- 3. A redirected Film answers for its survivor, in both directions ---------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world();exec(file,filmSql(1),filmSql(2,{claims:false}),filmSql(3),filmSql(4,{claims:false}),filmSql(5,{claims:false}));
 const id=await publish(file,[docFilm(1)]);
 const redirect=(from,to)=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(film(from))},${q(film(to))},${q(AT)})`;
 exec(file,redirect(2,1),redirect(4,3),redirect(5,4),slotSql(id,{canon:film(5),tmdb:'3'}));
 assert.deepEqual(await running(file,[1,2,3,4,5].map(film)),{1:true,2:true,3:true,4:true,5:true},'the loser has the show of its survivor, and the survivor the row still bound to a loser two hops away');
}

// ---- 4. The cap: the row asked for is not enough to say no --------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 const id=await publish(file,[docFilm(1,[1,2,3,4].map(c=>showOf(c)))]);
 // the rows the read looks at (the cap and one more) are stale and the one valid row lies behind them: unknown, which has the class of a known show
 exec(file,slotSql(id,{canon:film(2),tmdb:'999'}),slotSql(id,{canon:film(2),tmdb:'999'}),slotSql(id,{canon:film(2),tmdb:'2'}));
 const got=await running(file,[film(1),film(2)]);
 assert.deepEqual(got,{1:true,2:null});
 assert.equal(klass(got[2]),'live');
}

// ---- 5. No readable pinned generation: unknown for every Film ----------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 const none={1:null,2:null},ids=[film(1),film(2)];
 assert.deepEqual(await running(file,ids),none,'nothing was ever published');
 await publish(file,[docFilm(1)]);
 assert.deepEqual(await running(file,ids),{1:true,2:false});
 const fail=text=>({onQuery:sql=>{if(sql.includes(text))throw new Error('D1_ERROR: unavailable');}});
 assert.deepEqual(await running(file,ids,fail('published_epg_authority')),none,'the marker cannot be read');
 assert.deepEqual(await running(file,ids,fail('published_epg_show')),none,'the show rows cannot be read');
 const held=copyOf(file);exec(held,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");
 assert.equal((await running(held,ids))[2],null,'the canonical Film domain is not readable: unknown');
 for(const change of ["cutover='held'","mode='r2'"]){
  const shut=copyOf(file);exec(shut,`UPDATE published_epg_authority SET ${change} WHERE id=1`);
  assert.deepEqual(await running(shut,ids),none,change);
 }
}
function copyOf(file){const to=path.join(root,'c'+(copies++)+'.sqlite');fs.copyFileSync(file,to);return to;}

// ---- 6. Discovery has not finished its replay of the pinned run: nothing is known yet (ADR 0267) ------------------------------------------------------------------------------------------------------------
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 const id=await publish(file,[docFilm(1)],{replayed:false});
 const ids=[film(1),film(2)],texts=[];
 assert.deepEqual(await running(file,ids),{1:null,2:null},'Discovery may still assign a slot');
 await availabilityPriorityFacts(envOf(file,{onQuery:text=>texts.push(text)}),ids);
 assert.equal(texts.length,1,'one statement, and no row is read');
 exec(file,mark(id));
 assert.deepEqual(await running(file,ids),{1:true,2:false},'the mark settles it');
 const older=migratedCopy(path.join(root,'v90.sqlite'),90);
 assert.deepEqual(await availabilityPriorityFacts(envOf(older),ids),new Map(ids.map(id=>[id,null])),'a schema without the mark: unknown');
}

// ---- 7. One pick is judged on one generation ------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world(),count=2*AVAILABILITY_PRIORITY_PAGE+3,all=Array.from({length:count},(_,i)=>i+1);
 exec(file,...all.map(n=>filmSql(n)));
 const listed=all.filter(n=>n%2);
 await publish(file,listed.map(n=>docFilm(n)));
 const ids=all.map(film),expected=new Map(ids.map((id,i)=>[id,!!((i+1)%2)]));
 const snapshots=[],seen=await availabilityPriorityFacts(envOf(file,{onQuery:text=>{if(text.includes('guardFailed'))snapshots.push(text);}}),[...ids,ids[0]]);
 assert.deepEqual(seen,expected,'more Films than one page: every Film answered once');
 assert.equal(snapshots.length,3,'three pages, one snapshot each');
 // the pin moves before a given snapshot: whatever an earlier page said belongs to another generation
 const next=`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('next','published',${q(AT)},'${'b'.repeat(64)}',${q(AT)},${q(AT)});UPDATE published_epg_authority SET programme_run_id='next',generation=generation+1 WHERE id=1`;
 for(const at of [1,2,3]){
  const moving=copyOf(file);let n=0;
  const got=await availabilityPriorityFacts(envOf(moving,{onQuery:text=>{if(text.includes('guardFailed')&&++n===at)exec(moving,next);}}),ids);
  assert.deepEqual([...new Set(got.values())],[null],'moved inside page '+at);
 }
 // the pin moves after the last snapshot, before the reader's own fence: only the reason says so
 {
  const moving=copyOf(file);let snaps=0,done=false;
  const got=await availabilityPriorityFacts(envOf(moving,{onQuery:text=>{if(text.includes('guardFailed'))snaps++;else if(snaps===3&&!done){done=true;exec(moving,next);}}}),ids);
  assert.deepEqual([done,...new Set(got.values())],[true,null]);
 }
 // the pin moves BETWEEN two pages: each page is coherent in itself, the pick is not
 {
  const moving=copyOf(file);let snaps=0,done=false;
  const got=await availabilityPriorityFacts(everyProbe(envOf(moving,{onQuery:text=>{if(text.includes('guardFailed'))snaps++;else if(snaps===1&&!done&&text===AVAILABILITY_COLUMNS_PROBE_SQL){done=true;exec(moving,next);}}})),ids);
  assert.equal(done,true,'the move happened between the pages');
  assert.deepEqual([...new Set(got.values())],[null]);
 }
 // one page that cannot be read leaves only its own Films unknown
 let n=0;
 const partial=await availabilityPriorityFacts(envOf(file,{onQuery:text=>{if(text.includes('guardFailed')&&++n===2)throw new Error('D1_ERROR: timeout');}}),ids);
 assert.deepEqual(ids.map(id=>partial.get(id)),ids.map((id,i)=>i>=AVAILABILITY_PRIORITY_PAGE&&i<2*AVAILABILITY_PRIORITY_PAGE?null:expected.get(id)));
 assert.deepEqual(await availabilityPriorityFacts({get DB(){throw new Error('not read');}},[]),new Map(),'no Film: nothing is read');
}

// ---- 8. The regression of the replaced read, through a real pick: real publisher keys, a Film with a show and no personal fact is `live` ---------------------------------------------------------------
const due=n=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,due_since,updated_at) VALUES (${q(film(n))},'core','tmdb',0,'due','live',${q(AT)},${q(AT)})`;
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 await publish(file,[docFilm(1),docFilm(2,[])]);
 assert.deepEqual(rows(file,'SELECT film_id FROM published_epg_member ORDER BY 1').map(r=>r.film_id),['L1','L2'],'production-shaped member keys');
 exec(file,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,"+q(AT)+",'owner')","UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2","UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1",due(1),due(2));
 const picked=await dueFilms(envOf(file),{now:'2026-12-20T11:00:00.000Z',universal:true,occurrences:{state:'absent'}});
 assert.deepEqual(picked.live.map(item=>[item.filmId,item.personal,item.available]),[[film(1),false,true]],'a Film with a show and no personal fact is live');
 assert.deepEqual(picked.background.map(item=>[item.filmId,item.personal,item.available]),[[film(2),false,false]]);
}

// ---- 9. Only the Films whose class depends on the fact are asked ------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world();exec(file,filmSql(1),filmSql(2));
 await publish(file,[docFilm(1),docFilm(2)]);
 exec(file,`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(film(1))},${q(AT)})`);
 const ids=[film(1),film(2)];
 const asked=async(options,only=ids)=>{const lists=[];const facts=await relevanceFacts(envOf(file,{onQuery:(text,params)=>{if(text.includes('guardFailed'))lists.push(params);}}),only,options);return {facts,reads:lists.length};};
 const universal=await asked({universal:true,occurrences:{state:'absent'}});
 assert.deepEqual(ids.map(id=>[universal.facts.get(id).personal,universal.facts.get(id).available]),[[true,null],[false,true]],'a personal Film is not asked');
 assert.equal(universal.reads,1);
 assert.equal((await asked({universal:true,occurrences:{state:'absent'}},[film(1)])).reads,0,'no Film depends on the fact: no by-film read');
 const unknown=await asked({universal:true,occurrences:{state:'unknown'}});
 assert.deepEqual([unknown.reads,...ids.map(id=>unknown.facts.get(id).available)],[0,null,null],'universal: an unknown personal fact is live already');
 const scoped=await asked({universal:false,occurrences:{state:'absent'}});
 assert.deepEqual(ids.map(id=>[scoped.facts.get(id).personal,scoped.facts.get(id).available]),[[true,null],[null,true]],'scoped: every Film that is not known personal is asked');
}

// ---- 10. The drain's lazy pick (`availability:'heads'`) picks the same Films as a whole classification --------------------------------------------------------------------------------------------------------------
// Everything the drain takes from a pick (ADR 0280): in each class the first Film that lacks core and the first that does not, the head of the core stream, and so whether the class has any.
const laneHeads=(due,lane)=>({rest:due[lane].find(item=>!item.core)?.filmId??null,lacking:due[lane].find(item=>item.core)?.filmId??null,stream:due.core[lane][0]?.filmId??null});
const heads=due=>({live:laneHeads(due,'live'),background:laneHeads(due,'background'),addressed:due.addressed.map(item=>item.filmId),preferMarked:due.preferMarked});
const lists=due=>({live:due.live,background:due.background,coreLive:due.core.live,coreBackground:due.core.background});
const total=due=>Object.values(lists(due)).reduce((sum,list)=>sum+list.length,0);
{
 const count=180,all=Array.from({length:count},(_,i)=>i+1),stamp=minute=>new Date(Date.parse(AT)-3600000+minute*1000).toISOString();
 const template=world();
 exec(template,...all.map(n=>filmSql(n)));
 exec(template,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,"+q(AT)+",'owner')","UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2","UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1",
  "INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3a',1,1,1,"+q(AT)+"),('discovery',1,1,1,"+q(AT)+")");
 // deterministic pseudo-random layouts
 let seed=1;const random=n=>(seed=(seed*48271)%2147483647)%n;
 // each layout: which Films have a show, which are personal, which have incomplete coverage
 const layouts=[
  ['mixed',n=>random(2),n=>!random(5),n=>!random(9)],
  ['rare shows',n=>!random(40),()=>false,()=>false],
  ['rare absences',n=>random(40),()=>false,()=>false],
  ['every Film has a show',()=>true,()=>false,()=>false],
  ['no Film has a show',()=>false,n=>!random(30),()=>false],
  ['only the last due Film has no show',n=>n!==count,()=>false,()=>false],
  ['only the last due Film has a show',n=>n===count,()=>false,()=>false],
  ['every Film personal',()=>false,()=>true,()=>false],
 ];
 let compared=0,shorter=0;const seen=new Set();
 for(const [label,shows,personal,unbound] of layouts){
  const file=copyOf(template);
  const withShow=all.filter(n=>shows(n)),watched=all.filter(n=>personal(n)),partial=all.filter(n=>unbound(n));
  const id=await publish(file,withShow.map(n=>docFilm(n)));
  if(watched.length)exec(file,...watched.map(n=>`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(film(n))},${q(AT)})`));
  if(partial.length)exec(file,...partial.map(n=>slotSql(id,{canon:null,tmdb:String(n)})));
  // both cohorts, fresh and ripe ranges, so that a pick holds more Films than one window; due order is not id order. `terminal` Films have a core and owe credits, the others lack core; `old` ones are due first, so the Films that
  // lack core and are not old reach the pick through the core stream only
  const stateSql=(n,{terminal,old})=>{const part=(name,source,status)=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,retry_at,due_since,updated_at) VALUES (${q(film(n))},'${name}','${source}',0,'${status}',${q(n%2?'live':'history')},${n%3||status!=='due'?'NULL':q(stamp(0))},${q(stamp((old?0:200)+(label.startsWith('only')?n:(n*71)%count)))},${q(AT)})`;
   return terminal?[part('core','letterboxd','complete'),part('credits','tmdb','due')]:[part('core','tmdb','due')];};
  const terminal=n=>n%7<3,old=n=>n%5<3;
  exec(file,...all.flatMap(n=>stateSql(n,{terminal:terminal(n),old:old(n)})),
   ...all.map(n=>`INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES (${q(film(n))},${q(n%2?'discovery':'c3a')},${q(AT)},'k${n}')`));
  // the catch-up preference for marked Films, which reorders the pick (on in every second layout)
  if(layouts.findIndex(item=>item[0]===label)%2===0)exec(file,`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,revision,updated_at) VALUES (1,'',1,${q(AT)},${q(AT)},1,${q(AT)})`,
   ...all.filter(n=>n%11===0).map(n=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,due_since,updated_at) VALUES (${q(film(n))},'film','*',0,'active','check_anchors',${q(n%2?'live':'history')},${q(stamp(150+n%13))},${q(AT)})`));
  for(const universal of [true,false])for(const window of [50,7])for(const skip of [new Set(),new Set(all.filter(()=>!random(4)).map(film))]){
   const pickOf=availability=>dueFilms(envOf(file),{now:'2026-12-20T16:00:00.000Z',universal,window,skip,occurrences:{state:'absent'},availability});
   const whole=await pickOf('all'),lazy=await pickOf('heads'),none=await pickOf('none');
   assert.deepEqual(heads(lazy),heads(whole),`${label}, universal ${universal}, window ${window}`);
   for(const [name,list] of Object.entries(lists(lazy))){
    let at=0;for(const item of list){while(at<lists(whole)[name].length&&lists(whole)[name][at].filmId!==item.filmId)at++;assert.deepEqual(item,lists(whole)[name][at],label+': what is classified agrees with the whole classification, in its order');}
   }
   assert.equal(total(none),total(whole),'the runnable check sees the same Films');
   compared++;if(total(lazy)<total(whole))shorter++;
   for(const item of whole.core.live.concat(whole.core.background))seen.add('stream');
   for(const item of whole.live.concat(whole.background))seen.add(item.core?'lacking':'rest');
   if(whole.preferMarked)seen.add('marked');
  }
  if(label==='mixed'){
   let reads=0;
   const pickOf=(availability,onQuery=null)=>dueFilms(envOf(file,{onQuery}),{now:'2026-12-20T16:00:00.000Z',universal:true,occurrences:{state:'absent'},availability});
   const got=await pickOf('heads',text=>{if(text.includes('guardFailed'))reads++;}),whole=await pickOf('all');
   assert.ok(reads<=2&&total(got)<total(whole)/2,'a mixed pick classifies only its head: '+reads+' reads, '+total(got)+' of '+total(whole));
  }
  if(label==='only the last due Film has no show'){
   // the pin moves between two slices: the whole pick is unknown, as one read of the whole pick would be
   const moving=copyOf(file);let snaps=0,done=false;
   const got=await dueFilms(everyProbe(envOf(moving,{onQuery:text=>{if(text.includes('guardFailed'))snaps++;else if(snaps===1&&!done&&text===AVAILABILITY_COLUMNS_PROBE_SQL){done=true;exec(moving,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('next','published',${q(AT)},'${'b'.repeat(64)}',${q(AT)},${q(AT)});UPDATE published_epg_authority SET programme_run_id='next',generation=generation+1 WHERE id=1`);}}})),{now:'2026-12-20T16:00:00.000Z',universal:true,occurrences:{state:'absent'},availability:'heads'});
   const left=got.live.concat(got.core.live);
   assert.deepEqual([done,got.background,got.core.background,left.length>HEAD_FIRST_SLICE,left.every(item=>item.available===null)],[true,[],[],true,true]);
  }
 }
 assert.ok(compared===layouts.length*8&&shorter>0,'the lazy pick was really shorter somewhere');
 assert.deepEqual([...seen].sort(),['lacking','marked','rest','stream'],'every kind of Film and the catch-up order were compared');
 // the drain reads from a pick only what `heads` promises: the length of a list, the heads of the two kinds of a class and the head of its core stream
 const drain=fs.readFileSync('src/catalog-enrichment-drain.js','utf8');
 const uses=drain.match(/\bdue(\.core)?(\.(live|background)\b|\[[a-zA-Z]+\])(\.[a-zA-Z]+(\([^()]*\))?)?/g);
 assert.ok(uses.length>=8);
 for(const use of uses)assert.match(use,/^(\.\.\.)?due(\.core)?(\.(live|background)|\[lane\])(\.length|\.find\(item=>!item\.core\)|\.filter\(item=>item\.core\)|\.some\(item=>!item\.core\))?$/,use);
}

// ---- 11. Wired and read-only ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const name='catalog-enrichment-availability';
 const users=fs.readdirSync('src',{recursive:true}).map(String).filter(f=>f.endsWith('.js')&&f!==name+'.js'&&new RegExp("from '[^']*"+name).test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(users,['catalog-enrichment-drain.js'],'one caller');
 const build=fs.readFileSync('build.mjs','utf8');
 assert.ok(build.indexOf("'src/"+name+".js'")>0&&build.indexOf("'src/"+name+".js'")<build.indexOf("'src/catalog-enrichment-drain.js'"),'scoped in the bundle before the drain');
 assert.ok(!/published_epg_member/.test(fs.readFileSync('src/catalog-enrichment-drain.js','utf8')),'the drain reads no membership');
 const source=fs.readFileSync('src/'+name+'.js','utf8').replace(/\/\/.*$/gm,'');
 assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE)\b/.test(source),'read-only');
 assert.ok(!/published_epg_(show|member)/.test(source),'the show rows are read by the shared reader only, and membership is not read');
 const file=world();exec(file,filmSql(1));await publish(file,[docFilm(1)]);
 const before=fs.readFileSync(file);
 await availabilityPriorityFacts(envOf(file),[film(1),'film:none']);
 assert.ok(before.equals(fs.readFileSync(file)),'the database is unchanged');
}
console.log('catalog-enrichment-availability: all sections passed');
