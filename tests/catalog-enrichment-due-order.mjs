// AIR-816 (ADR 0244 decision 5, amended 2026-12-22): `retry_at` decides when a deferred Film is eligible again, never its place. Real migrated schema, synthetic ids, injected fetches; nothing is applied anywhere.
//  A  the production shape: old deferred first-core Films behind more than 1,000 never-deferred ones lead the pick and are worked first;  B  the same on the anchor stream;  C  a retry in the future is not eligible;
//  D  page budget, `incomplete` and one cursor per range;  E  reads per pick and the plans of the statements actually sent;  F  failing Films: transport outcomes and thrown errors leave the head and healthy Films progress.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import {migratedCopy} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-due-order-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const NOW='2026-12-22T14:40:00.000Z';
for(const text of ["UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');",
 `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${NOW}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;`])sqlite(template,text);
let n=0;
function world(seed,options={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 sqlite(file,'BEGIN;'+seed+'DELETE FROM enrichment_signal;COMMIT;');
 return {file,env:{DB:d1Standin(file,options)}};
}
const id=number=>'film:tmdb:'+number;
const minutes=(iso,delta)=>new Date(Date.parse(iso)+delta*60000).toISOString();
const q=value=>value===null?'NULL':"'"+value+"'";
const film=number=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id(number)}',2,NULL,'K${number}','${NOW}');INSERT INTO film_external_id VALUES ('${id(number)}','tmdb','${number}',1,0,NULL);`;
// the Film row the planner keeps; `anchor` leaves the anchor check due
const state=(number,part,{source=part==='film'?'*':'tmdb',due,retry=null,cohort='live',status=part==='film'?'active':'due',reason=null})=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at,plan_epoch) VALUES ('${id(number)}','${part}','${source}',0,'${status}',${q(reason)},'${cohort}',0,'${due}',${q(retry)},'${due}',0);`;
const range=(count,fn)=>Array.from({length:count},(_,i)=>fn(i)).join('');
const ids=due=>[...due.live,...due.background].map(item=>item.filmId);
const pick=(w,over={})=>D.dueFilms(w.env,{now:NOW,universal:true,occurrences:{state:'absent'},...over});

const FRESH=1200,DEFERRED=120;
const freshDue=i=>minutes('2026-12-16T00:00:00.000Z',i*4),deferredDue=i=>minutes('2026-12-09T08:00:00.000Z',i*2);
const backlog=range(FRESH,i=>film(100000+i)+state(100000+i,'credits',{due:freshDue(i)}))+range(DEFERRED,i=>film(200000+i)+state(200000+i,'core',{due:deferredDue(i),retry:minutes(deferredDue(i),1)}));

// ---- A. the production shape ----
{
 const w=world(backlog);
 const due=await pick(w);
 const order=ids(due);
 assert.equal(order[0],id(200000),'the Film that has waited longest leads, though it was deferred once and more than 1,000 never-deferred Films are due');
 assert.deepEqual(order.slice(0,D.BUDGET.window),Array.from({length:D.BUDGET.window},(_,i)=>id(200000+i)),'a full window of ripe Films, oldest first');
 assert.equal(order[D.BUDGET.window],id(100000),'the never-deferred Films follow in the same order: they keep their own window');
 const since=[...due.live].map(item=>item.dueSince);
 assert.deepEqual(since,[...since].sort(),'one order by due_since across both ranges');
}

// ---- B. the anchor stream has the same shape (deferFilm writes a retry on a Film row that awaits its anchor check) ----
{
 const w=world(range(300,i=>film(110000+i)+state(110000+i,'film',{reason:'check_anchors',due:freshDue(i)}))+film(210000)+state(210000,'film',{reason:'check_anchors',due:deferredDue(0),retry:minutes(deferredDue(0),1)}));
 assert.equal(ids(await pick(w))[0],id(210000),'a deferred anchor check whose retry passed is not behind the never-deferred ones');
}

// ---- C. eligibility: a retry in the future is not picked; at its time the Film takes its place by due_since ----
{
 const retry=minutes(NOW,5);
 const w=world(film(1)+state(1,'core',{due:'2026-12-01T00:00:00.000Z',retry})+film(2)+state(2,'core',{due:'2026-12-10T00:00:00.000Z'})+film(3)+state(3,'core',{due:'2026-11-30T00:00:00.000Z',retry:minutes(NOW,-1)}));
 assert.deepEqual(ids(await pick(w)),[id(3),id(2)],'backed off: not eligible');
 assert.deepEqual(ids(await pick(w,{now:retry})),[id(3),id(1),id(2)],'due: placed by its wait, not by its retry');
 // the live and background classes and the addressed selection are chosen outside this order: a Film with more than one row counts once, by its oldest
 const both=world(film(4)+state(4,'core',{due:'2026-12-02T00:00:00.000Z',retry:minutes(NOW,-1)})+state(4,'credits',{due:'2026-12-05T00:00:00.000Z'}));
 const [only,...rest]=[...(await pick(both)).live,...(await pick(both)).background].filter((item,i,all)=>all.findIndex(other=>other.filmId===item.filmId)===i);
 assert.deepEqual([only.filmId,only.dueSince,rest.length],[id(4),'2026-12-02T00:00:00.000Z',0],'one Film, its oldest due time, whichever range held it');
}

// ---- D. the page budget, `incomplete` and the cursor belong to one range ----
{
 const window=5,ripe=window*D.MAX_PAGES*2+3;
 const w=world(range(ripe,i=>film(220000+i)+state(220000+i,'core',{due:deferredDue(i),retry:minutes(deferredDue(i),1)}))+film(229999)+state(229999,'core',{due:'2026-12-08T00:00:00.000Z',retry:minutes(NOW,-1)}));
 const skip=new Set(Array.from({length:ripe},(_,i)=>id(220000+i))),cursors=new Map();
 let found=null,picks=0;
 while(!found&&picks++<6){
  const due=await pick(w,{window,skip,cursors});
  assert.ok(due.examined.live<=window*D.MAX_PAGES,'one range reads at most its page budget');
  found=ids(due)[0]||null;
  if(!found){assert.equal(due.incomplete,true,'an unread rest of the ripe range is never "nothing there"');assert.deepEqual([...cursors.keys()],['live:runnable:ripe'],'only the range that stopped keeps a cursor');}
 }
 assert.deepEqual([found,picks],[id(229999),3],'the pick continues from the cursor and reaches the Film behind the head');
 assert.equal(cursors.size,0,'a range that found work starts again at its head');
 // a fresh head that is skipped does not spend the ripe range's budget
 const mixed=world(range(ripe,i=>film(230000+i)+state(230000+i,'core',{due:deferredDue(i)}))+film(239999)+state(239999,'core',{due:NOW,retry:minutes(NOW,-1)}));
 const due=await pick(mixed,{window,skip:new Set(Array.from({length:ripe},(_,i)=>id(230000+i))),cursors:new Map()});
 assert.deepEqual([ids(due),due.incomplete],[[id(239999)],true]);
}

// ---- E. the cost of one pick, and the plans of the statements it sends ----
{
 const seen=[];
 const w=world(backlog,{onQuery:text=>{seen.push(text);}});
 const quiet=world('');
 assert.equal((await pick(quiet)).pages,14,'an empty queue: 2 cohorts x (2 runnable ranges + 2 anchor ranges + 1 occupancy scan + 2 core-first ranges, ADR 0280)');
 const due=await pick(w);
 assert.equal(due.pages,15,'a full window needs one page per range, plus the live-fact core read of the one range whose core window came back full (AIR-816)');
 assert.equal(due.examined.live,2*D.BUDGET.window,'the rows read are one window per range, not the backlog');
 const inner=seen.filter(text=>/ORDER BY r\.ra/.test(text)&&!text.includes("s.reason='credits_other_namespace'")).map(text=>text.slice(text.indexOf('FROM (')+6,text.lastIndexOf(') AS r ORDER BY')));
 assert.equal(inner.length,13);
 for(const sql of inner){
  const plan=(await w.env.DB.prepare('EXPLAIN QUERY PLAN '+sql).all()).results.map(row=>row.detail.replace(/^[|`\s-]+/,'')),main=plan.find(line=>/^(SEARCH|SCAN) s\b/.test(line));
  assert.match(main,/USING INDEX catalog_enrichment_state_(runnable|anchor) /,main);
  assert.ok(!plan.some(line=>/TEMP B-TREE/.test(line)),'index order, no sort: '+plan.join(' | '));
  // every range is bounded on both sides of what it reads: fresh by the empty key and the due_since keyset, ripe by the '0' start and now
  assert.match(main,sql.includes("COALESCE(s.retry_at,'')=''")?/\(cohort=\? AND <expr>=\? AND due_since>\?\)|\(cohort=\? AND <expr>=\? AND \(due_since,.*\)>\(.*\)\)/:/\(cohort=\? AND <expr>>\? AND <expr><\?\)/,main);
 }
}

// ---- F. failing Films leave the head ----
const movie=number=>({id:number,release_date:'1999-03-30',runtime:100,overview:'s'+number,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:number*10+1,name:'A',order:0}],crew:[{id:number*10+2,name:'D',job:'Director'}]},translations:{translations:[]},images:{posters:[]}});
const res=(status,body='')=>({status,ok:status===200,headers:{get:()=>null},text:async()=>body,body:null});
const upstream=(down=()=>false)=>{const asked=[];const impl=async url=>{url=String(url);if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));const number=Number(/movie\/(\d+)/.exec(url)[1]);asked.push(number);return down(number)?res(503):res(200,JSON.stringify(movie(number)));};impl.asked=asked;return impl;};
let runs=0;
const drain=(w,time,fetchImpl)=>D.drain(w.env,{runId:'run-'+(runs++),clock:()=>new Date(time.ms+=100).toISOString(),tools:{},fetchImpl,handoff:async()=>({ok:true,present:false})});
const done=(w,from,count)=>rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata WHERE film_id IN (${Array.from({length:count},(_,i)=>q(id(from+i))).join(',')})`)[0].n;
const planned=(number,due,retry)=>film(number)+state(number,'film',{reason:'check_anchors',due,retry});
// a Film whose own state cannot be read: every attempt throws out of `processFilm`
const throwFor=films=>text=>{if(/^SELECT .* FROM catalog_enrichment_state WHERE film_id='/.test(text)&&!/MAX\(transport_streak\)/.test(text))for(const film of films)if(text.includes("film_id='"+film+"'"))throw new Error('unreadable state');};
{
 // transport outcomes: twelve old deferred Films whose source is down are asked once each, then the healthy ones are worked in the SAME run
 const w=world(range(12,i=>planned(300+i,deferredDue(i),minutes(deferredDue(i),1)))+range(6,i=>planned(400+i,freshDue(i),null)));
 const up=upstream(number=>number<400),time={ms:Date.parse(NOW)};
 const result=await drain(w,time,up);
 assert.equal(result.stop,'parked');assert.equal(done(w,400,6),6,'every healthy Film progressed behind twelve failing older ones');
 assert.equal(up.asked.filter(number=>number<400).length,12,'each failing Film was asked once: its retry moved into the future');
}
{
 // thrown errors: the 1, 5, 15, 60 minute deferral. Two such Films cost two attempts and never stop the run.
 const poison=new Set([id(500),id(501)]);
 const w=world(range(2,i=>planned(500+i,deferredDue(i),minutes(deferredDue(i),1)))+range(6,i=>planned(600+i,freshDue(i),null)),{onQuery:throwFor(poison)});
 const result=await drain(w,{ms:Date.parse(NOW)},upstream());
 assert.equal(result.counts.errors,2);assert.equal(done(w,600,6),6,'the healthy Films finish in the same run');
}
{
 // three such Films reach the run's own stop (`error_backoff`, ADR 0219 decision 6) before a healthy one is picked. The order does not hold them: until their retry is due they are out of the pick, and the next run inside that time
 // works the healthy Films.
 const poison=new Set([id(510),id(511),id(512)]);
 const w=world(range(3,i=>planned(510+i,deferredDue(i),minutes(deferredDue(i),1)))+range(6,i=>planned(700+i,freshDue(i),null)),{onQuery:throwFor(poison)});
 const time={ms:Date.parse(NOW)};
 const first=await drain(w,time,upstream());
 assert.deepEqual([first.stop,done(w,700,6)],['error_backoff',0]);
 const next=await D.dueFilms(w.env,{now:new Date(time.ms).toISOString(),universal:true,occurrences:{state:'absent'}});
 assert.ok(!ids(next).some(film=>poison.has(film)),'the failing Films left the head');
 await drain(w,time,upstream());
 assert.equal(done(w,700,6),6,'the healthy Films progress while the failing ones are backed off');
}

// ---- G. ADR 0280: a Film that lacks core is served before an older credits backlog, core only; while both wait, the rest keeps about one unit in eight ----
{
 const older=range(80,i=>film(800+i)+state(800+i,'film',{due:freshDue(i)})+state(800+i,'credits',{due:freshDue(i)}));
 const lacking=film(900)+state(900,'film',{due:NOW})+state(900,'core',{due:NOW})+film(901)+state(901,'film',{due:NOW})+state(901,'core',{due:NOW})+state(901,'credits',{due:NOW});
 const w=world(older+lacking);
 const due=await pick(w,{window:5});
 assert.ok(!ids(due).includes(id(900)),'behind the ordinary window');
 assert.deepEqual(due.core.live.map(item=>item.filmId),[id(900),id(901)],'the core stream finds them');
 const asked=upstream(),time={ms:Date.parse(NOW)};
 await D.drain(w.env,{runId:'core-first',clock:()=>new Date(time.ms+=100).toISOString(),tools:{},fetchImpl:asked,handoff:async()=>({ok:true,present:false}),maxFilms:1});
 assert.equal(asked.asked[0],900,'the first Film served lacks core');
 assert.equal(done(w,900,1),1);
 assert.equal(rows(w.file,"SELECT json_extract(counts_json,'$.committedCore') AS n FROM catalog_enrichment_tick WHERE tick_id LIKE 'core-first%'")[0].n>0,true,'the split is recorded in the tick, so a handover keeps it');
 // the rest is not starved: with the recorded history all core, the next pick is ordinary work
 const w2=world(older+film(900)+state(900,'film',{due:NOW})+state(900,'core',{due:NOW})+`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('t0','${NOW}','finished','{"committedCore":7}');`);
 const asked2=upstream();
 await D.drain(w2.env,{runId:'rest-turn',clock:()=>new Date(time.ms+=100).toISOString(),tools:{},fetchImpl:asked2,handoff:async()=>({ok:true,present:false}),maxFilms:1});
 assert.equal(asked2.asked[0],800,'the rest turn takes the oldest other Film');
}
// ---- H. AIR-816: the core window is read before the class is known, so background Films that lack core must not hide a live one ----
{
 const pinned="UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='p' WHERE id=1;";
 const rated=number=>`INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('${id(number)}','${number}','c${number}','${'a'.repeat(64)}','T',2000,'k','tmdb_${number}','${NOW}','q','${NOW}');`;
 const retried=(number,day)=>state(number,'core',{due:'2026-12-0'+day+'T00:00:00.000Z',retry:minutes('2026-12-0'+day+'T00:00:00.000Z',1)});
 // live by a show only: the row is attached to the Film by film.id, whatever its storage id
 const shown=number=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,basis,source_tmdb,canonical_film_id) VALUES ('p','tmdb_${number}','c1',${Date.parse(NOW)+3600000},${Date.parse(NOW)+7200000},'discovery','${number}','${id(number)}');`;
 // 30 background Films lack core and passed their retry earlier than the rated Film; an older live Film only needs credits
 const w=world(`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('p','published','${NOW}','${'b'.repeat(64)}','${NOW}','${NOW}');`+pinned
  +range(30,i=>film(1000+i)+retried(1000+i,1))+film(2000)+rated(2000)+retried(2000,5)+film(2001)+shown(2001)+retried(2001,6)+film(3000)+rated(3000)+state(3000,'credits',{due:'2026-12-01T00:00:00.000Z'}));
 const due=await pick(w,{window:5});
 assert.ok(due.background.length>0,'the Films without a live fact are background');
 assert.deepEqual([...due.live,...due.core.live].filter(item=>item.core).map(item=>item.filmId),[id(2000),id(2001)],'the live Films that lack core are found behind the background head');
 // the same Film seen by the ordinary window through a credits row only still lacks core
 const split=world(film(1)+state(1,'credits',{due:'2026-12-01T00:00:00.000Z'})+state(1,'core',{due:'2026-12-20T00:00:00.000Z'})+film(2)+state(2,'credits',{due:'2026-12-02T00:00:00.000Z'})+film(10)+state(10,'core',{due:'2026-12-10T00:00:00.000Z'}));
 const seen=await pick(split,{window:2});
 assert.equal([...seen.live,...seen.core.live].find(item=>item.filmId===id(1))?.core,true);
}
// ---- I. ADR 0281: a Film that lacks core goes before any other Film work, a background one before live credits; the rest keeps its turn ----
{
 const pinned=`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('p','published','${NOW}','${'b'.repeat(64)}','${NOW}','${NOW}');UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='p' WHERE id=1;`;
 const rated=number=>`INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('${id(number)}','${number}','c${number}','${'a'.repeat(64)}','T',2000,'k','tmdb_${number}','${NOW}','q','${NOW}');`;
 const seed=pinned+film(800)+rated(800)+state(800,'film',{due:'2026-12-01T00:00:00.000Z'})+state(800,'credits',{due:'2026-12-01T00:00:00.000Z'})+film(900)+state(900,'film',{due:NOW})+state(900,'core',{due:NOW});
 const first=async(w,runId)=>{const asked=upstream(),time={ms:Date.parse(NOW)};await D.drain(w.env,{runId,clock:()=>new Date(time.ms+=100).toISOString(),tools:{},fetchImpl:asked,handoff:async()=>({ok:true,present:false}),maxFilms:1});return asked.asked[0];};
 const w=world(seed);
 const due=await pick(w);
 assert.deepEqual([due.live.map(item=>item.filmId),due.background.map(item=>item.filmId)],[[id(800)],[id(900)]]);
 assert.equal(await first(w,'all-core-first'),900,'a background Film that lacks core goes before older live credits');
 assert.equal(await first(world(seed+`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('t0','${NOW}','finished','{"committedCore":7}');`),'all-rest-turn'),800,'the other work keeps its turn');
 // among Films that lack core the live ones still lead
 assert.equal(await first(world(seed+film(801)+rated(801)+state(801,'film',{due:NOW})+state(801,'core',{due:NOW})),'all-live-core'),801);
}
// ---- J. AIR-1013 (ADR 0291): a front Film goes before all other work that has core, live included; Films without core stay first and keep only the eighth from it; the list is read by the signal key ----
{
 const marker=number=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_ref,armed_at) VALUES ('source_changed','${id(number)}','letterboxd','credits',1,1,'consumed','air_1013_name_link','${NOW}');`;
 const rated=number=>`INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('${id(number)}','${number}','c${number}','${'a'.repeat(64)}','T',2000,'k','tmdb_${number}','${NOW}','q','${NOW}');`;
 // the front Film is younger than every other one and lies far behind the window
 const older=range(60,i=>film(800+i)+rated(800+i)+state(800+i,'film',{due:freshDue(i)})+state(800+i,'credits',{due:freshDue(i)}));
 const front=film(950)+state(950,'film',{due:NOW})+state(950,'credits',{source:'letterboxd',due:NOW,cohort:'history'});
 const lacking=film(900)+state(900,'film',{due:NOW})+state(900,'core',{due:NOW});
 // the marker is written after `world` cleared the inbox
 const make=seed=>{const w=world(older+seed);sqlite(w.file,marker(950));return w;};
 const picked=async(w,runId)=>{const seen=[];const time={ms:Date.parse(NOW)};await D.drain(w.env,{runId,clock:()=>new Date(time.ms+=100).toISOString(),tools:{},fetchImpl:upstream(),handoff:async()=>({ok:true,present:false}),maxFilms:1});for(const row of rows(w.file,"SELECT counts_json AS c FROM catalog_enrichment_tick WHERE tick_id LIKE '"+runId+"%'"))seen.push(JSON.parse(row.c));return seen[0];};
 const w=make(front);
 assert.deepEqual(await D.frontFilms(w.env,{now:NOW}),[id(950)]);
 const plan=[];
 const spy=world(older+front,{onQuery:text=>{if(/FROM enrichment_signal g/.test(text))plan.push(text);}});sqlite(spy.file,marker(950));
 await D.frontFilms(spy.env,{now:NOW});
 const detail=(await spy.env.DB.prepare('EXPLAIN QUERY PLAN '+plan[0]).all()).results.map(row=>row.detail);
 assert.ok(detail.some(line=>/SEARCH g USING (COVERING )?INDEX sqlite_autoindex_enrichment_signal_1/.test(line))&&!detail.some(line=>/SCAN s\b|TEMP B-TREE/.test(line)),detail.join(' | '));
 assert.equal((await picked(w,'front-first')).front,1,'ahead of 60 older live Films');
 assert.equal((await picked(make(front+lacking),'front-core')).front,undefined,'a Film without core still goes first');
 const turn=make(front+lacking);sqlite(turn.file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('t0','${NOW}','finished','{"committedCore":7}');`);
 assert.equal((await picked(turn,'front-turn')).front,1,'the eighth of the other work goes to the front Film');
}
console.log('catalog-enrichment-due-order: ok');
