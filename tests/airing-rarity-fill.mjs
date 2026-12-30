// AIR-1271 / ADR 0322 section 6: the operator fill of the Airing Rarity projection over the real migration chain plus the staged carrier. Real sqlite behind an offline fake of the
// D1 HTTP API, through the production transport createD1Adapter, so batches report the real per-statement changes the compare-and-set reads. No production, provider or network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {createD1Adapter} from '../scripts/d1-adapter.mjs';
import {CLOSE_CONFIRMATION,CONFIRMATION,boundary,close,dryRun,fill,fillBinding,independentDays,parseArgs,verify} from '../scripts/airing-rarity-fill.mjs';
import {backfill} from '../scripts/airing-history-backfill.mjs';
import {addDays,readFilmRarity} from '../src/airing-rarity.js';
import {maintainAiringRarity} from '../src/airing-rarity-maintenance.js';
import {beginRarityRepair,finishRarityRepair} from '../src/airing-rarity-repair.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-rarity-fill-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const CARRIER=fs.readFileSync('migrations/staged/film-airing-rarity.sql','utf8');
const H=3600000,D=24*H;
const at=text=>Date.parse(text),iso=ms=>new Date(ms).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const NOW=at('2027-03-01T10:00:00Z');
const day=(n,hour=12)=>at(addDays('2027-03-01',-n)+'T'+String(hour).padStart(2,'0')+':00:00Z');
const dayKey=n=>addDays('2027-03-01',-n);
const T='2026-12-01T00:00:00.000Z';

let worlds=0;
function world({carrier=true,headers=60,films=['a','b','c','d','e','f']}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');
 migratedCopy(file,121);  // the predecessor of 0122: the tables are added below, or absent
 const cli=text=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim();};
 const exec=text=>{cli('BEGIN;'+text+';COMMIT;');};
 const select=text=>{const out=cli(text+';');return out?JSON.parse(out):[];};
 exec("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;"+(carrier?CARRIER:''));
 let runs=0;
 const writes=[],hooks={};
 const w={
  writes,hooks,
  run:exec,
  sql:select,
  film(id,tmdb){exec(insert('film',{id,contract_version:1,updated_at:T})+insert('canonical_revision',{kind:'film',id,revision:1,updated_at:T},'INSERT OR IGNORE')+insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}));},
  tmdbOf:id=>w.sql('SELECT value FROM film_external_id WHERE film_id='+q(id))[0]?.value??'9999',
  merge(from,to){exec(insert('film_redirect',{from_id:from,to_film_id:to,at:T})+'UPDATE OR IGNORE film_external_id SET film_id='+q(to)+' WHERE film_id='+q(from)+';DELETE FROM film_external_id WHERE film_id='+q(from));},
  history(rows,{basis='discovery'}={}){exec(rows.map(([film,start,channel='h'])=>{const ref=film?w.tmdbOf(film):'9999';return insert('airing_history',{channel_id:channel,start_ms:start,end_ms:start+2*H,channel,epg_title:'t',basis,film_id:'tmdb_'+ref,source_tmdb:ref,canonical_film_id:film},'INSERT OR REPLACE');}).join(''));},
  header(publishedAt){const run='head-'+(++runs);exec(insert('published_epg_generation',{programme_run_id:run,phase:'published',published_at:iso(publishedAt),payload_sha256:sha(run),created_at:iso(publishedAt),discovery_replayed_at:iso(publishedAt)}));return run;},
  publish(publishedAt,shows=[]){
   const run=w.header(publishedAt);
   exec(shows.map(([film,start,channel='p'])=>insert('published_epg_show',{programme_run_id:run,film_id:'tmdb_'+w.tmdbOf(film),channel_id:channel,channel,start_ms:start,end_ms:start+2*H,basis:'discovery',match_reason:'slot',source_tmdb:w.tmdbOf(film),canonical_film_id:film})).join('')+'UPDATE published_epg_authority SET programme_run_id='+q(run));
   return run;
  },
  state:()=>w.sql('SELECT * FROM film_airing_rarity_state')[0],
  row:film=>w.sql('SELECT * FROM film_airing_rarity WHERE film_id='+q(film))[0],
  rows:()=>w.sql('SELECT * FROM film_airing_rarity ORDER BY film_id'),
  async rarity(film,now=NOW){return (await readFilmRarity(fillBinding(w.adapter),[film],{nowMs:now})).films.get(film);},
 };
 // The D1 HTTP API: one request is one transaction; each statement answers its rows and meta.changes.
 w.adapter=createD1Adapter({target:{accountId:'x',apiToken:'x',endpoint:'http://offline',maxBatchStatements:100,maxBatchBytes:1<<20},databaseId:'x',retries:0,fetchImpl:async(url,{body})=>{
  const {sql:single,batch}=JSON.parse(body);
  const statements=batch?batch.map(item=>item.sql):[single];
  const isRead=text=>/^\s*(select|with)\b/i.test(text)&&!/\b(UPDATE \w+ SET|INSERT INTO|DELETE FROM)\b/i.test(text);
  const reads=statements.every(isRead);
  if(!reads){writes.push(...statements);await hooks.write?.(statements);}
  else await hooks.read?.(statements);
  let result;
  if(reads)result=statements.map(text=>({success:true,results:select(text.replace(/;\s*$/,'')),meta:{rows_written:0}}));
  else{
   // One transaction; `changes()` after each write prints exactly one line per statement.
   const counts=cli('BEGIN;\n'+statements.map(text=>text.replace(/;\s*$/,'')+';\nSELECT changes() AS n;').join('\n')+'\nCOMMIT;').split('\n').map(line=>JSON.parse(line)[0].n);
   assert.equal(counts.length,statements.length);
   result=counts.map(changes=>({success:true,results:[],meta:{changes,rows_written:0}}));
  }
  return {ok:true,status:200,json:async()=>({success:true,result})};
 }});
 films.forEach((name,n)=>w.film('film:'+name,String(10*(n+1))));
 if(headers)for(let n=headers;n>=1;n--)w.header(day(n,6));
 if(carrier)exec(insert('notification_pass',{id:1,baseline_at:T,last_success_at:iso(NOW-H)},'INSERT OR REPLACE'));
 return w;
}
// a: 5 days (rare), b: 6 days (not rare), c: only a future show, d: history before the first marked publication, e: a current episode, f: nothing.
function catalogue(w){
 w.history([...[2,10,20,30,40].map(n=>['film:a',day(n),'a']),...[1,2,3,4,5,6].map(n=>['film:b',day(n),'b']),['film:d',day(70),'d'],['film:e',day(30),'e'],[null,day(3),'u']]);
 w.run(insert('film_show_episode',{film_id:'film:e',episode_at:iso(NOW-2*H),silent:0,last_show_start_ms:NOW+D}));
 w.publish(NOW-H,[['film:a',NOW+D,'p'],['film:b',NOW+D,'q'],['film:c',NOW+D,'r'],['film:e',NOW+D,'s']]);
}
const clock=()=>NOW;
const run=(w,options={})=>fill(w.adapter,{page:2,clock,...options});

// ---- arguments: a dry run unless the exact confirmation ----
assert.equal(parseArgs([]).apply,false);
assert.equal(parseArgs(['--apply','--confirm',CONFIRMATION,'--max-pages','3']).maxPages,3);
assert.equal(parseArgs(['--close','--confirm',CLOSE_CONFIRMATION]).close,true);
for(const argv of [['--apply'],['--apply','--confirm',CLOSE_CONFIRMATION],['--close'],['--apply','--close','--confirm',CONFIRMATION],['--page','0'],['--nope']])assert.throws(()=>parseArgs(argv));

// ---- the dry run reads only, with or without the schema, and calibrates from the facts ----
for(const carrier of [false,true]){
 const w=world({carrier});catalogue(w);
 const report=await dryRun(w.adapter,{page:2,now:NOW});
 assert.deepEqual(w.writes,[]);
 assert.equal(report.schema,carrier);
 assert.equal(report.readiness.reliable,false);
 const c=report.calibration;
 assert.deepEqual([c.catalogue.films,c.catalogue.rare,c.catalogue.notRare,c.catalogue.unknown,c.catalogue.unknownShare],[6,4,1,1,0.167]);
 assert.deepEqual([c.catalogue.daysInWindow['5'],c.catalogue.daysInWindow['6plus'],c.windowUnattached,c.coverageEnough],[1,1,1,true]);
 assert.deepEqual([c.catalogue.rareWithShow,c.catalogue.rareWithShowFirstKnown,c.catalogue.rareWithShowReturned,c.catalogue.rareWithShowTooSoon],[3,1,1,1]);
}

// ---- apply: interrupted, resumed, concurrent changes, completion only after verification ----
{
 const w=world();catalogue(w);
 // d has two days older than the window: the writer keeps only the latest of them.
 w.history([['film:d',day(80),'o2']]);
 const first=await run(w,{maxPages:1});
 assert.deepEqual([first.outcome,first.started,first.pages],['partial',true,1]);
 const started=w.state();
 assert.deepEqual([started.fill_cursor,started.fill_completed_at,started.fill_paged_at,started.activated_at],['film:b',null,null,null]);
 assert.equal(await w.rarity('film:a'),'unknown','not complete');
 // Between the runs: the next publication (generation advance), a cancelled future show of c, and a merge of the already paged a into b.
 w.publish(NOW-H/2,[['film:a',day(0,7),'p'],['film:e',NOW+D,'s']]);
 // A lost write response stops the run; the same command resumes.
 w.hooks.write=async statements=>{if(statements.some(text=>text.startsWith('UPDATE film_airing_rarity_state SET fill_cursor'))){w.hooks.write=null;throw new Error('connection lost');}};
 await assert.rejects(()=>run(w),error=>error.kind==='write_uncertain');
 assert.equal(w.state().fill_cursor,'film:b');
 const done=await run(w);
 assert.deepEqual([done.outcome,done.started,done.verification.ok,done.verification.stillDifferent,done.verification.sampleMismatched],['complete',false,true,0,0]);
 assert.equal(w.state().fill_started_at,started.fill_started_at);
 assert.deepEqual(done.readiness,{reliable:true,reason:null,coveredDays:done.readiness.coveredDays});
 assert.deepEqual(JSON.parse(w.row('film:a').recent_days),[0,2,10,20,30,40].map(dayKey),'the publication since the start is covered');
 assert.deepEqual([await w.rarity('film:a'),await w.rarity('film:b'),await w.rarity('film:c'),await w.rarity('film:f')],['not_rare','not_rare','unknown','unknown'],'6 days, cancelled show, missing history');
 assert.equal(w.row('film:f'),undefined);
 // The silent baseline: the current episode has its snapshot, nothing is activated and no notification is written.
 assert.deepEqual([w.row('film:e').held_state,w.state().activated_at,w.sql('SELECT COUNT(*) AS n FROM notification')[0].n],['rare',null,0]);
 // A repeat changes nothing; a restart repages and writes no row.
 const rows=w.rows();
 assert.equal((await run(w)).outcome,'already_complete');
 const again=await run(w,{restart:true});
 assert.deepEqual([again.outcome,again.started,again.written],['complete',true,0]);
 assert.deepEqual(w.rows(),rows);

 // Closing readiness answers unknown; only a verified run reopens it, and it repairs a wrong row first.
 assert.deepEqual(await close(w.adapter,{clock}),{closed:true,readiness:{reliable:false,reason:'not_filled',coveredDays:null}});
 assert.equal(await w.rarity('film:e'),'unknown');
 w.run("UPDATE film_airing_rarity SET recent_days='[]',latest_day=NULL,rare_from=NULL WHERE film_id='film:d'");
 const reopened=await run(w);
 assert.deepEqual([reopened.outcome,reopened.started,reopened.verification.different,reopened.verification.recomputed],['complete',false,1,1]);
 assert.deepEqual(JSON.parse(w.row('film:d').recent_days),[dayKey(70)]);

 // A merge after completion is folded by the pass the verified run makes.
 w.merge('film:d','film:a');
 const merged=await run(w,{restart:true});
 assert.deepEqual([merged.outcome,merged.verification.retired,merged.verification.sampleMerged],['complete',0,1]);
 assert.equal(w.row('film:d'),undefined);
}

// ---- a publication that arrives during the verification is not overwritten with the facts of the older run ----
{
 const w=world();catalogue(w);
 assert.equal((await run(w)).outcome,'complete');
 w.run("UPDATE film_airing_rarity SET recent_days='[]',latest_day=NULL,rare_from=NULL WHERE film_id='film:a'");
 w.hooks.read=async statements=>{if(statements[0].startsWith('SELECT x.film_id,x.recent_days')){w.hooks.read=null;w.publish(NOW-H/2,[['film:a',day(0,7),'p']]);}};
 const out=await verify(w.adapter,{state:w.state(),page:10,now:NOW});
 assert.deepEqual([out.ok,out.stillDifferent,out.sampleMismatched],[true,0,0]);
 assert.equal(JSON.parse(w.row('film:a').recent_days)[0],dayKey(0));
}

// ---- a late correction by an out-of-band writer in the middle of a fill ----
{
 const w=world();catalogue(w);
 await run(w,{maxPages:2});
 await beginRarityRepair(w.adapter,'fix');
 await assert.rejects(()=>run(w),{reason:'repair_in_progress'});
 assert.equal(w.state().fill_completed_at,null);
 w.history([['film:a',day(41),'z']]);
 await finishRarityRepair(w.adapter,'fix',['film:a']);
 const done=await run(w);
 assert.equal(done.outcome,'complete');
 assert.equal(JSON.parse(w.row('film:a').recent_days).length,6);
 // A repair that starts between the computation and the cursor write refuses the write.
 const raced=world();catalogue(raced);
 raced.hooks.write=async statements=>{if(statements.some(text=>text.startsWith('INSERT INTO film_airing_rarity ('))){raced.hooks.write=null;raced.run("UPDATE film_airing_rarity_state SET repair_run='r',repair_epoch=repair_epoch+1");}};
 await assert.rejects(()=>run(raced),{reason:'repair_in_progress'});
 assert.deepEqual([raced.rows(),raced.state().fill_cursor],[[],null]);
}

// ---- the coverage boundary, the earlier days and the missing facts ----
{
 const w=world({headers:20});
 await assert.rejects(()=>run(w),{reason:'history_empty'});
 w.history([['film:a',day(60),'a'],['film:a',day(40),'a']]);w.history([['film:a',day(50),'a']],{basis:'title'});
 assert.deepEqual(await boundary(w.adapter),{strictFromDay:dayKey(23),historySince:dayKey(60),earlyCoveredDays:[dayKey(60),dayKey(40)]});
 w.publish(NOW-H,[]);
 const done=await run(w);
 assert.deepEqual([done.outcome,done.readiness.reliable,done.readiness.reason],['complete',false,'coverage_thin'],'filled, not yet reliable');
 const bare=world({headers:0});
 bare.history([['film:a',day(2),'a']]);
 await assert.rejects(()=>run(bare),{reason:'no_marked_generation'});
 assert.equal(bare.state(),undefined);
 await assert.rejects(()=>run(world({carrier:false})),{reason:'schema_absent'});
}

// ---- the independent check: the pinned row wins its slot, an untrusted reference does not count, a retired id does ----
{
 const w=world();
 w.history([['film:a',day(1),'a'],['film:a',day(2),'b'],['film:b',day(3),'c']]);
 w.run("UPDATE airing_history SET source_tmdb='555' WHERE channel_id='a'");
 w.merge('film:b','film:a');
 const redirects=w.sql('SELECT from_id,to_film_id FROM film_redirect');
 w.run(insert('film_external_id',{film_id:'film:a',scheme:'letterboxd',value:'x',trusted:1,conflicting:0}));
 assert.deepEqual(await independentDays(w.adapter,'film:a',{redirects,pinned:[{c:'b',s:day(2),f:'film:c',lid:null,tmdb:'30'}],today:dayKey(0)}),[dayKey(3)]);
 // Older than the window: only the latest one, as the writer stores.
 w.history([['film:c',day(1),'w1'],['film:c',day(70),'w2'],['film:c',day(80),'w3']]);
 assert.deepEqual(await independentDays(w.adapter,'film:c',{redirects,pinned:[],today:dayKey(0)}),[dayKey(1),dayKey(70)]);
}

// ---- the hourly pass: a soft statement cap, finished by later passes ----
{
 const w=world();catalogue(w);
 assert.equal((await run(w)).outcome,'complete');
 w.history([0,1,2].map(n=>['film:f',day(n,7),'n'+n]));
 const db=fillBinding(w.adapter),log=()=>{};
 const capped=await maintainAiringRarity({DB:db},{now:NOW,pageSize:2,maxStatements:8,log});
 assert.equal(capped.outcome,'partial');
 let out=capped;
 for(let n=0;n<20&&out.outcome!=='ok';n++)out=await maintainAiringRarity({DB:db},{now:NOW,pageSize:2,maxStatements:20,log});
 assert.equal(out.outcome,'ok');
 assert.equal(JSON.parse(w.row('film:f').recent_days).length,3);
}

// ---- the history backfill asks for no Film list while the projection tables are absent ----
{
 const w=world({carrier:false});
 const asked=[];
 await backfill({all:(text,params)=>{asked.push(text);return w.adapter.all(text,params);},run:w.adapter.run.bind(w.adapter)},{apply:true});
 assert.ok(!asked.some(text=>text.startsWith('SELECT DISTINCT canonical_film_id')));
}
console.log('airing rarity fill: dry run, resume, concurrency, verification, close');
