// AIR-1270 / ADR 0322: the shared Airing Rarity rules, the maintenance step and the history repair protocol over the real migration chain plus the staged carrier. Offline scratch sqlite behind the
// D1 stand-in; the measured part runs on the workerd D1 engine. No production, provider or network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {IDENTITY_MAX_REDIRECT_HOPS} from '../src/film-aggregate-resolver.js';
import {AIRING_HISTORY_CAPTURE_SQL} from '../src/published-epg.js';
import {RARITY_REDIRECT_HOPS,addDays,coveredRarityDays,rareFilterSql,readFilmRarity,readRarityReliability} from '../src/airing-rarity.js';
import {SLOTS_SQL,maintainAiringRarity} from '../src/airing-rarity-maintenance.js';
import {beginRarityRepair,earlyCoverage,finishRarityRepair} from '../src/airing-rarity-repair.js';
import {createD1Adapter} from '../scripts/d1-adapter.mjs';
import {attach,revert} from '../scripts/airing-history-attach.mjs';
import {backfill} from '../scripts/airing-history-backfill.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-rarity-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const CARRIER=fs.readFileSync('migrations/staged/film-airing-rarity.sql','utf8');
const H=3600000,D=24*H;
const at=text=>Date.parse(text),iso=ms=>new Date(ms).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\nBEGIN;\n'+text+';\nCOMMIT;',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const T='2026-12-01T00:00:00.000Z';
const NOW=at('2027-03-01T10:00:00Z');
const day=(n,hour=12)=>at(addDays('2027-03-01',-n)+'T'+String(hour).padStart(2,'0')+':00:00Z');
const dayKey=n=>addDays('2027-03-01',-n);

let worlds=0;
function world({carrier=true,filled=true,started=true}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');
 migratedCopy(file,121);  // the predecessor of 0122: the tables are added below, or absent
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;"+(carrier?CARRIER:''));
 let runs=0,pinned=null;
 const w={
  file,
  run:text=>exec(file,text),
  sql:text=>{const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];},
  db:options=>d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5,batchMeta:true,...options}),
  film(id,tmdb){exec(file,insert('film',{id,contract_version:1,updated_at:T},'INSERT OR IGNORE')+insert('canonical_revision',{kind:'film',id,revision:1,updated_at:T},'INSERT OR IGNORE')+(tmdb?insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}):''));},
  tmdbOf:id=>w.sql('SELECT value FROM film_external_id WHERE film_id='+q(id))[0]?.value??'9999',
  merge(from,to){exec(file,insert('film_redirect',{from_id:from,to_film_id:to,at:T})+'UPDATE OR IGNORE film_external_id SET film_id='+q(to)+' WHERE film_id='+q(from)+';DELETE FROM film_external_id WHERE film_id='+q(from)+';');},
  // History rows: [film or null, start, channel?]
  history(rows,{basis='discovery'}={}){exec(file,rows.map(([film,start,channel='h',tmdb])=>{const ref=tmdb??(film?w.tmdbOf(film):'9999');return insert('airing_history',{channel_id:channel,start_ms:start,end_ms:start+2*H,channel,epg_title:'t',basis,film_id:'tmdb_'+ref,source_tmdb:ref,canonical_film_id:film},'INSERT OR REPLACE');}).join('\n'));},
  header(publishedAt,{replayed=true}={}){const run='head-'+(++runs);exec(file,insert('published_epg_generation',{programme_run_id:run,phase:'published',published_at:iso(publishedAt),payload_sha256:sha(run),created_at:iso(publishedAt),discovery_replayed_at:replayed?iso(publishedAt):null}));return run;},
  publish(publishedAt,shows=[]){
   const run=w.header(publishedAt);
   exec(file,shows.map(([film,start,channel='p'],n)=>insert('published_epg_show',{programme_run_id:run,film_id:'tmdb_'+w.tmdbOf(film),channel_id:channel,channel,start_ms:start,end_ms:start+2*H,basis:'discovery',match_reason:'slot',source_tmdb:w.tmdbOf(film),canonical_film_id:film})).join('\n')+'UPDATE published_epg_authority SET programme_run_id='+q(run)+';');
   pinned=run;return run;
  },
  episode(film,episodeAt,{silent=0,last=NOW}={}){exec(file,insert('film_show_episode',{film_id:film,episode_at:iso(episodeAt),silent,last_show_start_ms:last},'INSERT OR REPLACE'));},
  state:()=>w.sql('SELECT * FROM film_airing_rarity_state')[0],
  row:film=>w.sql('SELECT * FROM film_airing_rarity WHERE film_id='+q(film))[0],
  rows:()=>w.sql('SELECT * FROM film_airing_rarity ORDER BY film_id'),
  async maintain(now=NOW,options={}){const lines=[];const result=await maintainAiringRarity({DB:w.db(options.db)},{now,log:line=>lines.push(JSON.parse(line)),...options});assert.notEqual(result.outcome,'failed',result.reason);return result;},
  async rarity(film,now=NOW,options={}){return (await readFilmRarity(w.db(),[film],{nowMs:now,...options})).films.get(film);},
  // The owner-approved fill has started (and completed): coverage from 1 December, one marked publication per day, a live notification pass.
  fill({completed=filled,maintained=iso(NOW-H),from='2026-12-01',headers=true}={}){
   if(headers)for(let n=90;n>=1;n--)w.header(day(n,6));
   exec(file,insert('film_airing_rarity_state',{id:1,fill_started_at:iso(NOW-2*H),...(completed?{fill_completed_at:iso(NOW-H),fill_paged_at:iso(NOW-H)}:{}),strict_from_day:from,early_covered_days:'[]',history_since:from,maintained_published_at:maintained,last_success_at:maintained})
    +insert('notification_pass',{id:1,baseline_at:T,last_success_at:iso(NOW-H)},'INSERT OR REPLACE'));
  },
 };
 for(const [id,tmdb] of [['film:a','10'],['film:b','20'],['film:c','30'],['film:z','99']])w.film(id,tmdb);
 if(started&&carrier)w.fill();
 if(carrier)w.publish(NOW-H,[['film:z',NOW+D]]);
 return w;
}
// What the fill does for a film: mark it stale so the step computes it from the whole window.
const seed=(w,...films)=>w.run(films.map(film=>insert('film_airing_rarity',{film_id:film,stale:1},'INSERT OR IGNORE')).join(''));
const answers=(w,films,now)=>Promise.all(films.map(film=>w.rarity(film,now)));

assert.equal(RARITY_REDIRECT_HOPS,IDENTITY_MAX_REDIRECT_HOPS);

// ---- inert: no schema, no fill, a repair in progress; the Worker hourly tick calls the step ----
{
 const bare=world({carrier:false,started:false});
 assert.deepEqual(await bare.maintain(),{outcome:'inert',reason:'schema_absent'});
 assert.equal((await readRarityReliability(bare.db(),{nowMs:NOW})).reason,'schema_absent');
 assert.deepEqual(await beginRarityRepair({all:async text=>bare.sql(text),run:async()=>assert.fail('no write')},'x'),{present:false});
 const w=world({started:false});
 assert.deepEqual(await w.maintain(),{outcome:'inert',reason:'not_filled'});
 assert.equal(w.state(),undefined,'the step never starts a fill');
 assert.equal((await readRarityReliability(w.db(),{nowMs:NOW})).reason,'not_filled');
 assert.match(fs.readFileSync(workerBundle().index,'utf8'),/AiringRarityMaintenance\.maintainAiringRarity\(env/);
}

// ---- 5 and 6 days, one day across channels, Madrid days and DST, future slots, ageing without a write ----
{
 const w=world();
 w.history([['film:a',day(2)],['film:a',day(2,15),'h2'],['film:a',day(10)],['film:a',day(20)],['film:a',day(30)],['film:a',day(40)],
  ...[1,3,4,5,6,7].map(n=>['film:b',day(n),'b']),
  // 23:30 UTC is the next Madrid day in winter; 22:30 UTC after the March change too.
  ['film:c',at('2027-02-20T23:30:00Z'),'c'],['film:c',at('2027-02-21T01:00:00Z'),'c2']]);
 w.publish(NOW-H,[['film:a',NOW+D],['film:b',NOW+D,'q'],['film:c',NOW+D,'r'],['film:z',NOW+D,'s']]);
 seed(w,'film:a','film:b','film:c');
 const out=await w.maintain();
 assert.equal(out.outcome,'ok');
 assert.deepEqual(JSON.parse(w.row('film:a').recent_days),[2,10,20,30,40].map(dayKey));
 assert.equal(w.row('film:a').rare_from,null);
 assert.equal(w.row('film:b').rare_from,addDays(dayKey(7),60));
 assert.deepEqual(JSON.parse(w.row('film:c').recent_days),['2027-02-21']);
 assert.deepEqual(await answers(w,['film:a','film:b','film:c','film:z']),['rare','not_rare','rare','rare'],'film:z: a future show and no row');
 assert.equal(await w.rarity('film:none'),'unknown','never scheduled');
 // The 6th day leaves the window: rare again on the 6th latest day plus 60 days, with no write.
 const before=w.rows();
 w.run("UPDATE film_airing_rarity_state SET maintained_published_at="+q(iso(day(-52)))+",last_success_at="+q(iso(day(-53)))+";UPDATE notification_pass SET last_success_at="+q(iso(day(-53))));
 for(let n=-1;n>=-52;n--)w.header(day(n,6));
 assert.equal(await w.rarity('film:b',day(-52)),'not_rare');
 assert.equal(await w.rarity('film:b',day(-53)),'rare');
 assert.deepEqual(w.rows(),before);
}

// ---- a repeated capture writes nothing; the real capture statement is what the step reads ----
{
 const w=world();
 const run=w.publish(NOW-2*H,[['film:a',NOW-10*H]]);
 w.publish(NOW-H,[['film:a',NOW+D]]);
 w.run(AIRING_HISTORY_CAPTURE_SQL.replace(/\?/g,q(run))+';');
 assert.equal((await w.maintain()).written,1);
 assert.deepEqual(JSON.parse(w.row('film:a').recent_days),[dayKey(0)]);
 const rows=w.rows();
 w.run(AIRING_HISTORY_CAPTURE_SQL.replace(/\?/g,q(run))+';');
 const again=await w.maintain(NOW+H);
 assert.deepEqual([again.outcome,again.written],['ok',0]);
 assert.deepEqual(w.rows(),rows);
 assert.equal(w.state().last_success_at,iso(NOW+H));
}

// ---- late assignment, correction and reassignment (old and new), the deletion of the last date, a cancelled future show ----
{
 const w=world();
 w.history([[null,day(1),'x',"10"]]);
 assert.equal((await w.maintain()).written,0);
 w.run("UPDATE airing_history SET canonical_film_id='film:a' WHERE channel_id='x'");
 await w.maintain();
 assert.equal(w.row('film:a').latest_day,dayKey(1));
 w.run("UPDATE airing_history SET canonical_film_id='film:b',source_tmdb='20',film_id='tmdb_20' WHERE channel_id='x'");
 await w.maintain();
 assert.equal(w.row('film:a'),undefined,'its last date is gone');
 assert.equal(w.row('film:b').latest_day,dayKey(1));
 assert.equal(await w.rarity('film:a'),'unknown');
 // A stale attachment (a reference the Film does not hold) does not count.
 w.run("UPDATE airing_history SET source_tmdb='555' WHERE channel_id='x'");
 await w.maintain();
 assert.equal(w.row('film:b'),undefined);
 // A future show is no airing day, and cancelling it changes nothing.
 w.publish(NOW-H,[['film:c',NOW+D]]);
 await w.maintain();
 assert.equal(w.row('film:c'),undefined);
 assert.equal(await w.rarity('film:c'),'rare');
 w.publish(NOW,[]);
 await w.maintain(NOW+H);
 assert.equal(await w.rarity('film:c',NOW+H),'unknown');
 // The pinned started row decides a slot history still holds with another Film.
 w.history([['film:a',day(0,7),'s']]);
 w.publish(NOW,[['film:b',day(0,7),'s']]);
 await w.maintain(NOW+H);
 assert.deepEqual([w.row('film:a'),w.row('film:b').latest_day],[undefined,dayKey(0)]);
}

// ---- merge: unknown until folded, then the union without duplicates; the retired row is deleted ----
{
 const w=world();
 w.history([['film:a',day(1),'a'],['film:a',day(2),'a'],['film:b',day(2,15),'b'],['film:b',day(3),'b']]);
 await w.maintain();
 w.merge('film:a','film:b');
 assert.equal(await w.rarity('film:b'),'unknown');
 await w.maintain();
 assert.equal(w.row('film:a'),undefined);
 assert.deepEqual(JSON.parse(w.row('film:b').recent_days),[1,2,3].map(dayKey));
 assert.equal(await w.rarity('film:b'),'rare');
}

// ---- episode snapshots: held through the run, silent unknown, thin coverage unknown, first known, re-evaluated with later facts ----
{
 const w=world();
 const start=at(dayKey(9)+'T12:00:00Z');
 w.history([['film:a',day(30),'a'],...[9,8,7,6,5,4,3,2,1].map(n=>['film:a',day(n),'a']),...[1,2,3,4,5,6].map(n=>['film:b',day(n),'b'])]);
 w.episode('film:a',start);w.episode('film:b',NOW-H,{silent:1});w.episode('film:c',NOW-H);
 w.publish(NOW-H,[['film:a',NOW+D],['film:b',NOW+D,'q'],['film:c',NOW+D,'r'],['film:z',NOW+D,'s']]);
 await w.maintain();
 const a=w.row('film:a');
 assert.deepEqual([a.held_state,a.held_from_day,a.held_previous_day,a.held_until],['rare',dayKey(9),dayKey(30),addDays(dayKey(9),60)]);
 assert.ok(a.rare_from>dayKey(0),'by days alone it is no longer rare');
 assert.equal(await w.rarity('film:a'),'rare','the hold');
 assert.deepEqual([w.row('film:b').held_state,w.row('film:b').held_from_day],['unknown',null]);
 assert.equal(await w.rarity('film:b'),'unknown');
 assert.deepEqual([w.row('film:c').held_state,w.row('film:c').held_previous_day,w.row('film:c').recent_days],['rare',null,'[]'],'first known');
 assert.equal(await w.rarity('film:c'),'rare');
 const revisions=w.rows().map(row=>row.revision);
 assert.equal((await w.maintain(NOW+H)).written,0);
 assert.deepEqual(w.rows().map(row=>row.revision),revisions);
 // The show ends: the hold ends, rare_from alone decides.
 assert.equal(await w.rarity('film:a',NOW+5*D,{reliability:{reliable:true,today:dayKey(-5),nowMs:NOW+5*D},knownShow:true}),'not_rare');
 // A repair adds earlier days: every recompute evaluates the snapshot again, and the hold ends.
 w.history([31,32,33,34,35].map(n=>['film:a',day(n),'old']));
 w.run("UPDATE film_airing_rarity SET stale=1 WHERE film_id='film:a'");
 assert.equal(await w.rarity('film:a'),'unknown','stale');
 await w.maintain(NOW+H);
 assert.deepEqual([w.row('film:a').held_state,w.row('film:a').held_until,w.row('film:a').held_from_day,w.row('film:a').stale],['not_rare',null,dayKey(9),0]);
 assert.equal(await w.rarity('film:a',NOW+H),'not_rare');
 // Fewer than 45 covered days before the episode.
 const thin=world();
 thin.run("UPDATE film_airing_rarity_state SET strict_from_day="+q(dayKey(20))+",history_since="+q(dayKey(20)));
 thin.history([['film:a',day(1),'a']]);thin.episode('film:a',NOW-H);
 await thin.maintain();
 assert.deepEqual([thin.row('film:a').held_state,thin.row('film:a').held_from_day],['unknown',dayKey(1)]);
 assert.equal((await readRarityReliability(thin.db(),{nowMs:NOW})).reason,'coverage_thin');
}

// ---- reliability gates, and coverage days ----
{
 const w=world();
 w.history([['film:a',day(1),'a']]);
 await w.maintain();
 const reason=async(now=NOW)=>(await readRarityReliability(w.db(),{nowMs:now})).reason;
 assert.equal(await reason(),null);
 for(const [change,expected,back] of [
  ['needs_refill=1','needs_refill','needs_refill=0'],['repair_run=\'r\'','repair_in_progress','repair_run=NULL'],
  ['last_success_at='+q(iso(NOW-49*H)),'maintenance_late','last_success_at='+q(iso(NOW))],
  ['maintained_published_at='+q(iso(NOW-61*D)),'publication_too_old','maintained_published_at='+q(iso(NOW-H))],
  ['fill_completed_at=NULL','not_filled','fill_completed_at='+q(iso(NOW))]]){
  w.run('UPDATE film_airing_rarity_state SET '+change);
  assert.equal(await reason(),expected);
  assert.equal(await w.rarity('film:a'),'unknown');
  w.run('UPDATE film_airing_rarity_state SET '+back);
 }
 w.run('UPDATE notification_pass SET last_success_at='+q(iso(NOW-49*H)));
 assert.equal(await reason(),'notification_pass_late');
 assert.throws(()=>rareFilterSql('f.id',{reliable:false}),/rarity_unreliable/);
 // 45 covered days are enough, 44 are not; a marked generation covers its 72 hours, an early day is one stored by the fill.
 const days=n=>coveredRarityDays({generations:[],strictFromDay:dayKey(0),earlyDays:Array.from({length:n},(_,i)=>dayKey(i+1)),historySince:dayKey(80),from:dayKey(59),to:dayKey(0)}).size;
 assert.deepEqual([days(44),days(45),days(70)],[44,45,59]);
 assert.equal(coveredRarityDays({generations:[{at:iso(day(0,6))}],strictFromDay:dayKey(10),earlyDays:[],historySince:dayKey(80),from:dayKey(59),to:dayKey(0)}).size,4);
}

// ---- the filter is a predicate before LIMIT, and the keyed read is the same expression ----
{
 const w=world();
 w.history([...[1,2,3,4,5,6].map(n=>['film:a',day(n),'a']),['film:b',day(1),'b']]);
 await w.maintain();
 const reliability=await readRarityReliability(w.db(),{nowMs:NOW});
 const filter=rareFilterSql('f.id',reliability,{knownShow:true});
 const page=await w.db().prepare('SELECT f.id FROM film f WHERE f.id IN (\'film:a\',\'film:b\') AND '+filter.sql+' ORDER BY f.id LIMIT 1').bind(...filter.params).all();
 assert.deepEqual(page.results.map(row=>row.id),['film:b']);
 assert.equal((await readFilmRarity(w.db(),['film:a','film:b',null],{nowMs:NOW})).films.get(null),'unknown');
}

// ---- restart, failure and retry: a long backlog is finished from the stored cursor, maintained_published_at only advances at the end ----
{
 const w=world({started:false});
 w.fill({maintained:iso(NOW-10*D),completed:true});
 w.publish(NOW-H,[]);
 const films=Array.from({length:12},(_,n)=>'film:p'+String(n).padStart(2,'0'));
 films.forEach((id,n)=>w.film(id,String(1000+n)));
 w.history(films.map((id,n)=>[id,day(1+n%8,n),'k'+n]));
 let out=await w.maintain(NOW,{pageSize:3,maxPages:2});
 assert.equal(out.outcome,'partial');
 assert.deepEqual([w.state().detect_phase,w.state().maintained_published_at],['history',iso(NOW-10*D)]);
 const cursor=w.state().detect_cursor;
 assert.ok(cursor);
 // A failed page is repeated from the cursor.
 let broken=true;
 const failed=await maintainAiringRarity({DB:w.db({onBatch:async()=>{if(broken)throw new Error('D1_ERROR: overloaded');}})},{now:NOW,pageSize:3,log:()=>{}});
 assert.equal(failed.outcome,'failed');
 assert.equal(w.state().detect_cursor,cursor);
 broken=false;
 for(let n=0;n<10&&out.outcome!=='ok';n++)out=await w.maintain(NOW,{pageSize:3,maxPages:3});
 assert.equal(out.outcome,'ok');
 assert.equal(w.rows().length,12);
 assert.deepEqual([w.state().detect_phase,w.state().detect_cursor,w.state().maintained_published_at],[null,null,iso(NOW-H)]);
 // More than 60 days without a pass: only a new fill clears it.
 w.run('UPDATE film_airing_rarity_state SET maintained_published_at='+q(iso(NOW-61*D))+',fill_completed_at='+q(iso(NOW-62*D))+',fill_started_at='+q(iso(NOW-63*D)));
 assert.equal((await w.maintain()).outcome,'needs_refill');
 assert.equal(w.state().needs_refill,1);
 assert.equal((await w.maintain()).outcome,'needs_refill');
}

// ---- a long source backlog does not hold back a new episode's snapshot: the first, partial pass already writes it ----
{
 const w=world({started:false});
 w.fill({maintained:iso(NOW-10*D),completed:true});
 w.publish(NOW-H,[]);
 const films=Array.from({length:12},(_,n)=>'film:q'+String(n).padStart(2,'0'));
 films.forEach((id,n)=>w.film(id,String(2000+n)));
 w.history(films.map((id,n)=>[id,day(1+n%8,n),'q'+n]));
 w.episode('film:q00',NOW-H);   // the newest slot: the last history page
 const out=await w.maintain(NOW,{pageSize:3,maxPages:2});
 assert.equal(out.outcome,'partial');
 assert.equal(w.row('film:q00')?.held_episode_at,iso(NOW-H));
}

// ---- races: a repair that starts mid-pass, and a writer that moves a row between the read and the write ----
{
 const w=world();
 w.history([['film:a',day(1),'a']]);
 let once=true;
 const raced=async change=>maintainAiringRarity({DB:w.db({onBatch:async()=>{if(once){once=false;w.run(change);}}})},{now:NOW,log:()=>{}});
 let out=await raced("UPDATE film_airing_rarity_state SET repair_run='r',repair_epoch=repair_epoch+1");
 assert.equal(out.outcome,'partial');
 assert.deepEqual([w.rows(),w.state().maintained_published_at],[[],iso(NOW-H)]);
 assert.deepEqual(await w.maintain(),{outcome:'inert',reason:'repair_in_progress'});
 w.run('UPDATE film_airing_rarity_state SET repair_run=NULL');
 await w.maintain();
 w.history([['film:a',day(0,7),'a']]);
 once=true;
 const success=w.state().last_success_at;
 out=await maintainAiringRarity({DB:w.db({onBatch:async()=>{if(once){once=false;w.run("UPDATE film_airing_rarity SET revision=revision+1");}}})},{now:NOW+H,log:()=>{}});
 assert.deepEqual([out.outcome,out.lost>0,w.state().last_success_at],['partial',true,success]);
 assert.equal((await w.maintain(NOW+H)).outcome,'ok');
 assert.equal(w.row('film:a').latest_day,dayKey(0));
}

// ---- the history repair protocol and the two out-of-band writers ----
// The production transport (createD1Adapter) over an offline fake of the D1 HTTP API, as in tests/airing-history-attach.mjs.
const adapterOf=w=>createD1Adapter({target:{accountId:'x',apiToken:'x',endpoint:'http://offline',maxBatchStatements:100,maxBatchBytes:1<<20},databaseId:'x',retries:0,fetchImpl:async(url,{body})=>{
 const {sql:text,batch}=JSON.parse(body);
 const run=statement=>{const read=/^\s*(select|with)\b/i.test(statement)&&!/\bUPDATE airing_history\b/.test(statement);const r=sqliteSync([...(read?['-json']:[]),'-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+statement,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return read&&r.stdout.trim()?JSON.parse(r.stdout):[];};
 const result=(batch||[{sql:text}]).map(item=>({success:true,results:run(item.sql),meta:{rows_written:0}}));
 return {ok:true,status:200,json:async()=>({success:true,result})};
}});
{
 const w=world();
 const adapter=adapterOf(w);
 await beginRarityRepair(adapter,'one');
 await assert.rejects(()=>beginRarityRepair(adapter,'two'),/rarity_repair_held: one/);
 await beginRarityRepair(adapter,'one');
 assert.equal(w.state().repair_epoch,2,'the same run takes over');
 await assert.rejects(()=>finishRarityRepair(adapter,'two',[]),/rarity_repair_not_held/);
 // An earlier day is covered by a Discovery row only.
 w.history([['film:a',day(100),'e']]);w.history([['film:a',day(99),'e']],{basis:'title'});
 assert.deepEqual(await earlyCoverage(adapter,dayKey(98)),{historySince:dayKey(100),earlyCoveredDays:[dayKey(100)]});
 w.merge('film:c','film:b');
 assert.deepEqual(await finishRarityRepair(adapter,'one',['film:a','film:c',null]),{present:true,markedStale:2});
 assert.deepEqual(w.rows().map(row=>[row.film_id,row.stale]),[['film:a',1],['film:b',1]]);
 assert.equal(w.state().repair_run,null);
}
{
 // The attach apply and revert: held over the writes; an interrupted run stays held and only its repeat finishes.
 const w=world();
 w.history([['film:a',day(3),'k',"10"],[null,day(2),'k2',"10"]]);
 const adapter=adapterOf(w);
 const manifest=[];
 await assert.rejects(()=>attach({...adapter,run:async(text,params)=>{await adapter.run(text,params);if(/^WITH a\(j\)/.test(text))throw new Error('interrupted');}},{apply:true,record:rows=>manifest.push(...rows),repairRun:'m'}),/interrupted/);
 assert.equal(w.state().repair_run,'m');
 assert.equal(await w.rarity('film:a'),'unknown');
 const report=await attach(adapter,{apply:true,record:rows=>manifest.push(...rows),repairRun:'m',recorded:[...manifest]});
 assert.equal(report.selected,0,'everything was written by the first try');
 assert.deepEqual([w.state().repair_run,w.row('film:a').stale],[null,1]);
 await w.maintain();
 assert.equal(JSON.parse(w.row('film:a').recent_days).length,2);
 await revert(adapter,manifest,{repairRun:'m'});
 assert.deepEqual([w.state().repair_run,w.row('film:a').stale],[null,1]);
 await w.maintain();
 assert.deepEqual(JSON.parse(w.row('film:a').recent_days),[dayKey(3)]);
}
{
 const w=world();
 w.publish(NOW-H,[['film:a',day(5),'bf']]);
 const report=await backfill(adapterOf(w),{apply:true});
 assert.ok(report.statements>0);
 assert.deepEqual([w.state().repair_run,w.row('film:a').stale],[null,1]);
}

// ---- measured on the workerd D1 engine: 2 000 Films, 60 days of history at 250 slots a day ----
{
 const w=world();
 const films=Array.from({length:2000},(_,n)=>'film:m'+n);
 w.run(films.map((id,n)=>insert('film',{id,contract_version:1,updated_at:T})+insert('film_external_id',{film_id:id,scheme:'tmdb',value:String(5000+n),trusted:1,conflicting:0})).join(''));
 const slots=[];
 for(let n=60;n>=1;n--)for(let c=0;c<250;c++)slots.push(insert('airing_history',{channel_id:'c'+c,start_ms:day(n,10)+c*1000,end_ms:day(n,11),channel:'c',epg_title:'t',basis:'discovery',film_id:'tmdb_'+(5000+(n*37+c)%2000),source_tmdb:String(5000+(n*37+c)%2000),canonical_film_id:'film:m'+((n*37+c)%2000)}));
 w.run(slots.join('\n'));
 w.publish(NOW-H,Array.from({length:400},(_,n)=>['film:z',NOW+n*60000,'f'+n]));
 // The state a completed fill leaves: every Film's row computed.
 w.run('UPDATE film_airing_rarity_state SET maintained_published_at='+q(iso(NOW-H)));
 seed(w,...films);
 for(let n=0;n<10;n++){const out=await w.maintain();if(out.outcome==='ok')break;}
 assert.equal(w.rows().filter(row=>row.stale===0).length,w.rows().length);
 const d1=await workerdD1(w.file);
 const measure=async(label,run)=>{d1.take();const started=Date.now();const out=await run();const stats=d1.take();console.log(JSON.stringify({measure:label,statements:stats.statements,rowsRead:stats.rowsRead,rowsWritten:stats.rowsWritten,sqlMs:Math.round(stats.sqlMs*10)/10,ms:Date.now()-started,out}));return {out,stats};};
 const idle=await measure('hourly pass, nothing changed',()=>maintainAiringRarity({DB:d1.DB},{now:NOW,log:()=>{}}));
 assert.deepEqual([idle.out.outcome,idle.out.written],['ok',0]);
 const added=Array.from({length:250},(_,c)=>insert('airing_history',{channel_id:'c'+c,start_ms:day(0,8)+c*1000,end_ms:day(0,9),channel:'c',epg_title:'t',basis:'discovery',film_id:'tmdb_'+(5000+c),source_tmdb:String(5000+c),canonical_film_id:'film:m'+c}));
 for(const statement of added)await d1.run(statement.slice(0,-1));
 const changed=await measure('a publication with 250 new slots',()=>maintainAiringRarity({DB:d1.DB},{now:NOW,log:()=>{}}));
 assert.equal(changed.out.outcome,'ok');
 assert.equal(changed.out.written,250);
 const reliability=await readRarityReliability(d1.DB,{nowMs:NOW});
 assert.equal(reliability.reliable,true);
 const filter=rareFilterSql('f.id',reliability);
 await measure('a filtered page of 50 over the film table',async()=>(await d1.DB.prepare('SELECT f.id FROM film f WHERE '+filter.sql+' ORDER BY f.id LIMIT 50').bind(...filter.params).all()).results.length);
 // The history is read by Film through its index, never scanned.
 const plan=(await d1.DB.prepare('EXPLAIN QUERY PLAN '+SLOTS_SQL).bind('[]','r',0,'r',0).all()).results.map(row=>row.detail).join('\n');
 assert.match(plan,/SEARCH h USING INDEX airing_history_by_film/);
 assert.doesNotMatch(plan,/SCAN (h|s|o)\b/);
 await d1.close();
}
console.log('airing rarity: rules, maintenance, repair protocol');
