// AIR-1070 (ADR 0291, stage 1): the reconciling step of the Notification Center on the real migration chain: episodes and covered days, the silent baseline and rebaseline, the reasons `anticipated` and `find`,
// personal facts, merged Films, inertness. Offline scratch sqlite behind the D1 stand-in; no production, provider or network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {pathToFileURL} from 'node:url';
import {migratedCopy} from './schema-template.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {IDENTITY_MAX_REDIRECT_HOPS} from '../src/film-aggregate-resolver.js';
import {NOTIFICATION_REDIRECT_HOPS,combineEpisodes,coveredBetween,coveredDays,reconcileNotifications} from '../src/notification-reconciler.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-notifications-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const H=3600000,D=24*H;
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const at=text=>Date.parse(text);
const iso=ms=>new Date(ms).toISOString();
const T='2026-12-01T00:00:00.000Z';

let worlds=0;
function world(){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');
 migratedCopy(file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;"
  +"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"
  +['A','B'].map(stage=>insert('personal_stage',{stage,state:'open',generation:1,flip_generation:1,updated_at:T})).join(''));
 let runs=0;
 const w={
  file,sql:text=>{const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];},
  run:text=>exec(file,text),
  film(id,tmdb){
   exec(file,insert('film',{id,contract_version:1,updated_at:T},'INSERT OR IGNORE')+insert('canonical_revision',{kind:'film',id,revision:1,updated_at:T},'INSERT OR IGNORE')
    +(tmdb?insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}):''));
  },
  // What mergeFilms leaves: a redirect, and the claims on the survivor.
  merge(from,to){exec(file,insert('film_redirect',{from_id:from,to_film_id:to,at:T})+'UPDATE OR IGNORE film_external_id SET film_id='+q(to)+' WHERE film_id='+q(from)+';DELETE FROM film_external_id WHERE film_id='+q(from)+';');},
  // One publication: a new pinned run with its shows ([film, start, tmdb?]). `publishedAt` without milliseconds is normalized by the step.
  publish(publishedAt,shows,{replayed=true,phase='published',pin=true,millis=true}={}){
   const run='run-'+(++runs),stamp=millis?iso(at(publishedAt)):publishedAt;
   exec(file,insert('published_epg_generation',{programme_run_id:run,phase,published_at:stamp,payload_sha256:sha(run),created_at:stamp,discovery_replayed_at:replayed?stamp:null})
    +insert('published_epg_document',{programme_run_id:run,kind:'programme',ordinal:0,payload_json:'{}'})
    +shows.map(([film,start,tmdb],n)=>insert('published_epg_show',{programme_run_id:run,film_id:'tmdb_'+(tmdb??w.tmdbOf(film)),channel_id:'c'+n,channel:'Name '+n,start_ms:at(start),end_ms:at(start)+2*H,basis:'discovery',match_reason:'slot',source_tmdb:tmdb??w.tmdbOf(film),canonical_film_id:film})).join('')
    +(pin?"UPDATE published_epg_authority SET programme_run_id='"+run+"';":''));
   return run;
  },
  tmdbOf:film=>w.sql('SELECT value FROM film_external_id WHERE film_id='+q(film)+" AND scheme='tmdb'")[0]?.value??'9999',
  predict(tmdb,rating,confidence){exec(file,insert('prediction_pointer',{film_id:'tmdb_'+tmdb,predicted_rating:rating,r2_key:'k',content_sha256:'s',updated_at:T,display_json:JSON.stringify({predictedRating:rating,confidence})},'INSERT OR REPLACE'));},
  bell(film,when){exec(file,insert('film_anticipation',{film_id:film,subscribed_at:iso(at(when)),subscribed_on:when.slice(0,10)},'INSERT OR REPLACE'));},
  setting(kind,enabled,when=null){exec(file,insert('notification_setting',{kind,enabled,enabled_at:when&&iso(at(when))},'INSERT OR REPLACE'));},
  async pass(now){
   const lines=[];
   const result=await reconcileNotifications({DB:d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5})},{now:at(now),log:line=>lines.push(JSON.parse(line))});
   assert.notEqual(result.outcome,'failed',result.reason);
   assert.equal(lines.length,1);
   return result;
  },
  episodes:()=>w.sql('SELECT * FROM film_show_episode ORDER BY film_id'),
  episode:film=>w.sql('SELECT * FROM film_show_episode WHERE film_id='+q(film))[0],
  notes:()=>w.sql('SELECT n.id,n.film_id,n.episode_at,n.read_at,r.kind,r.details_json FROM notification n JOIN notification_reason r ON r.notification_id=n.id ORDER BY n.id,r.kind'),
  kinds:()=>w.notes().map(row=>row.film_id+':'+row.kind).sort(),
  state:()=>w.sql('SELECT * FROM notification_pass')[0],
 };
 return w;
}
// Daily publications, each listing one unrelated filler show three days ahead, so the days in between are covered.
function daily(w,from,to,{filler='film:z',...options}={}){
 for(let day=at(from);day<=at(to);day+=D)w.publish(iso(day),[[filler,iso(day+3*D)]],options);
}
// A baseline at `now` with `shows` in the programme.
async function started(now,shows=[],setup=()=>{}){
 const w=world();
 for(const [id,tmdb] of [['film:a','10'],['film:b','20'],['film:c','30'],['film:z','99']])w.film(id,tmdb);
 setup(w);
 w.publish(iso(at(now)-H),[['film:z',iso(at(now)+D)],...shows]);
 assert.equal((await w.pass(now)).mode,'baseline');
 return w;
}

// ---- pure: covered days, DST, combine ----
{
 assert.equal(NOTIFICATION_REDIRECT_HOPS,IDENTITY_MAX_REDIRECT_HOPS);
 const days=coveredDays([{at:'2027-01-09T06:00:00.000Z',maxStart:at('2027-01-16T12:00:00Z')}]);
 assert.equal(days.size,11,'6..16 January');
 assert.equal(coveredBetween(days,at('2027-01-05T12:00:00Z'),at('2027-01-17T12:00:00Z')),11);
 assert.equal(coveredBetween(days,at('2027-01-06T12:00:00Z'),at('2027-01-16T12:00:00Z')),9,'strictly between');
 // Madrid days across both DST changes: each calendar day once.
 assert.equal(coveredDays([{at:'2027-03-31T00:30:00.000Z',maxStart:at('2027-04-01T12:00:00Z')}]).size,5,'28 March .. 1 April');
 assert.equal(coveredDays([{at:'2027-11-02T23:30:00.000Z',maxStart:at('2027-11-02T12:00:00Z')}]).size,3,'31 October .. 2 November');
 assert.equal(coveredBetween(new Set(['2027-03-28']),at('2027-03-27T22:59:00Z'),at('2027-03-28T22:00:00Z')),1,'23:59 Madrid on the 27th and 00:00 on the 29th');
 assert.deepEqual(combineEpisodes([{episodeAt:'b',silent:0,last:5,merged:['x']},{episodeAt:'a',silent:1,last:5,merged:[]},{episodeAt:'c',silent:0,last:1,merged:['y']}]),{episodeAt:'a',silent:1,last:5,merged:['b','c','x','y']});
}

// ---- unavailable reader writes nothing ----
{
 const w=world();
 assert.equal((await w.pass('2027-01-01T10:00:00Z')).outcome,'window_unavailable','no pinned run');
 assert.equal(w.state(),undefined);
}

// ---- baseline: silent, only on a replayed run; settings before the first tick; late facts stay silent ----
{
 const w=world();
 w.film('film:a','10');w.film('film:z','99');w.bell('film:a','2026-12-01T00:00:00Z');w.predict('10',5,'high');
 w.setting('find',1,'2026-12-01T00:00:00Z');
 w.publish('2027-01-01T08:00:00Z',[['film:a','2027-01-02T10:00:00Z']],{replayed:false});
 assert.equal((await w.pass('2027-01-01T09:00:00Z')).outcome,'awaiting_replay');
 assert.deepEqual([w.episodes(),w.state()],[[],undefined]);
 // A partial window (an unattached row) is accepted.
 w.run("UPDATE published_epg_generation SET discovery_replayed_at=published_at;"+insert('published_epg_show',{programme_run_id:'run-1',film_id:'tmdb_5',channel_id:'u',channel:'U',start_ms:at('2027-01-02T10:00:00Z'),end_ms:at('2027-01-02T12:00:00Z'),basis:'discovery',match_reason:'slot',source_tmdb:'5'}));
 const out=await w.pass('2027-01-01T10:00:00Z');
 assert.deepEqual([out.mode,out.window,out.outcome],['baseline','partial','ok']);
 assert.deepEqual(w.episodes().map(row=>[row.film_id,row.silent,row.episode_at]),[['film:a',1,'2027-01-01T10:00:00.000Z']]);
 assert.deepEqual([w.notes(),w.state().baseline_at],[[],'2027-01-01T10:00:00.000Z']);
 // A late attachment in the baseline generation is silent too (published before the baseline).
 w.film('film:b','20');w.predict('20',5,'high');
 w.run(insert('published_epg_show',{programme_run_id:'run-1',film_id:'tmdb_20',channel_id:'l',channel:'L',start_ms:at('2027-01-03T10:00:00Z'),end_ms:at('2027-01-03T12:00:00Z'),basis:'discovery',match_reason:'slot',source_tmdb:'20',canonical_film_id:'film:b'}));
 await w.pass('2027-01-01T11:00:00Z');
 assert.equal(w.episode('film:b').silent,0);
 assert.deepEqual(w.notes(),[],'no anticipated and no find for what was there at launch');
 // Repeat passes change nothing.
 const before=JSON.stringify([w.episodes(),w.notes()]);
 const again=await w.pass('2027-01-01T12:00:00Z');
 assert.equal(again.episodes,0);
 assert.equal(JSON.stringify([w.episodes(),w.notes()]),before);
}

// ---- first known show, reasons, published_at normalization, late reasons, read notification ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.predict('10',4.5,'medium');w.predict('20',4,'high');w.predict('30',4,'medium');w.film('film:d','40');w.film('film:e','50');w.predict('40',4.5,'medium');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-06T10:00:00Z'],['film:b','2027-01-05T10:00:00Z'],['film:c','2027-01-05T11:00:00Z'],['film:d','2027-01-05T11:00:00Z'],['film:e','2027-01-05T11:00:00Z']],{millis:false});
 w.run(insert('watchlist_film',{film_id:'film:d',updated_at:T}));
 w.bell('film:a','2027-01-01T12:00:00Z');w.bell('film:e','2027-01-02T08:30:00Z'); // film:e: the bell was set after the publication
 const out=await w.pass('2027-01-02T09:00:00Z');
 assert.equal(out.mode,'normal');
 assert.deepEqual(w.kinds(),['film:a:anticipated','film:a:find','film:b:find']);
 assert.equal(w.episode('film:a').episode_at,'2027-01-02T08:00:00.000Z','the generation, not the pass time');
 assert.deepEqual(JSON.parse(w.notes().find(row=>row.film_id==='film:a'&&row.kind==='find').details_json),{predictedRating:4.5,confidence:'medium',firstShow:{startMs:at('2027-01-06T10:00:00Z'),channelId:'c0',channel:'Name 0'}});
 assert.equal(w.sql('SELECT COUNT(*) n FROM notification')[0].n,2,'one notification per Film and episode');
 // A late prediction and a late bell-free credit-less reason: appended to the read notification, which stays read.
 w.run("UPDATE notification SET read_at='2027-01-02T09:30:00.000Z';");
 w.predict('30',5,'low');
 w.bell('film:b','2027-01-01T12:00:00Z');
 await w.pass('2027-01-02T10:00:00Z');
 assert.deepEqual(w.kinds(),['film:a:anticipated','film:a:find','film:b:anticipated','film:b:find','film:c:find']);
 assert.equal(w.notes().find(row=>row.film_id==='film:b').read_at,'2027-01-02T09:30:00.000Z');
 assert.equal(w.sql('SELECT COUNT(*) n FROM notification')[0].n,3);
 assert.equal(w.sql("SELECT COUNT(*) n FROM notification_reason WHERE kind NOT IN ('anticipated','find')")[0].n,0,'rare and person never fire');
}

// ---- settings: disabled emits nothing, re-enabling does not backfill ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.setting('find',0);w.predict('10',5,'high');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-05T10:00:00Z']]);
 await w.pass('2027-01-02T09:00:00Z');
 assert.deepEqual(w.notes(),[]);
 w.setting('find',1,'2027-01-02T10:00:00Z');
 await w.pass('2027-01-02T11:00:00Z');
 assert.deepEqual(w.notes(),[]);
}

// ---- personal: watched evidence, rewatch with a bell, a new viewing stops, unreadable authority skips the kind ----
{
 const w=await started('2027-01-01T10:00:00Z');
 for(const tmdb of ['10','20','30'])w.predict(tmdb,5,'high');
 w.run(insert('personal_fact',{film_id:'film:a',kind:'watched',value:1,observed_at:T,source:'owner',source_key:'k',observation_id:'a'.repeat(64),rev:1,updated_at:T}));
 const viewing=(film,date,observed)=>w.run(insert('personal_viewing',{film_id:film,viewing_key:'viewing:'+film+date,key_basis:'viewing_id',viewing_id:'1',watched_date:date,viewings:1,viewings_certain:1,ratings_at_entry_json:'[null]',rewatch:'unknown',aliases_json:'[]',changes_json:'[]',first_observed_at:observed,observed_at:observed,page:1,rev:1,updated_at:observed}));
 viewing('film:b','2026-01-01',T);
 w.bell('film:a','2027-01-01T11:00:00Z'); // watched long ago: a rewatch with a bell notifies
 w.run('ALTER TABLE watchlist_membership_authority RENAME TO held_authority;');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-05T10:00:00Z'],['film:b','2027-01-05T11:00:00Z'],['film:c','2027-01-05T12:00:00Z']]);
 const skipped=await w.pass('2027-01-02T09:00:00Z');
 assert.deepEqual([skipped.skipped,w.kinds()],[['find'],['film:a:anticipated']],'an unreadable Watchlist skips only find');
 w.run('ALTER TABLE held_authority RENAME TO watchlist_membership_authority;');
 await w.pass('2027-01-02T10:00:00Z');
 assert.deepEqual(w.kinds(),['film:a:anticipated','film:c:find'],'watched or rated evidence excludes find');
 // A new viewing consumes the bell: no new reason, the old one stays.
 viewing('film:c','2027-01-06','2027-01-06T00:00:00.000Z');w.bell('film:c','2027-01-01T11:00:00Z');
 await w.pass('2027-01-02T11:00:00Z');
 assert.deepEqual(w.kinds(),['film:a:anticipated','film:c:find']);
}

// ---- unreadable predictions: find is skipped and added by a later pass ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.predict('10',5,'high');w.run("UPDATE prediction_domain_authority SET mode='r2' WHERE id=1;");
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-05T10:00:00Z']]);
 assert.deepEqual((await w.pass('2027-01-02T09:00:00Z')).skipped,['find']);
 w.run("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;");
 await w.pass('2027-01-02T10:00:00Z');
 assert.deepEqual(w.kinds(),['film:a:find']);
}

// ---- episodes: 13 and 14 covered days; the ADR example; generations that count for nothing ----
{
 const scenario=async(returnStart,{bell=false}={})=>{
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
  daily(w,'2027-01-02T06:00:00Z','2027-01-08T06:00:00Z');
  if(bell)w.bell('film:a','2027-01-01T11:00:00Z');
  w.predict('10',5,'high');
  w.run("UPDATE notification_pass SET last_success_at='2027-01-09T06:30:00.000Z';"); // the hourly passes in between
  const run=w.publish('2027-01-09T06:00:00Z',[['film:a',returnStart]]);
  await w.pass('2027-01-09T07:00:00Z');
  return {w,run};
 };
 // The publication of 9 January covers 6..16; the baseline run of 1 January covers 29 December..2 January; the daily runs cover up to 11 January.
 const opened=(await scenario('2027-01-16T05:00:00Z',{bell:true})).w;
 assert.deepEqual([opened.episode('film:a').episode_at,opened.episode('film:a').silent],['2027-01-09T06:00:00.000Z',0],'2..15 January are 14 covered days');
 assert.deepEqual(opened.kinds(),['film:a:anticipated','film:a:find']);
 const thirteen=(await scenario('2027-01-15T10:00:00Z')).w;
 assert.deepEqual([thirteen.episode('film:a').silent,thirteen.episode('film:a').last_show_start_ms],[1,at('2027-01-15T10:00:00Z')],'13 covered days: the same episode');
 assert.deepEqual(thirteen.notes(),[]);
 // Without the days of unreplayed, withheld or pre-0091 publications the gap is not covered.
 for(const [label,options] of [['unreplayed or pre-0091',{replayed:false,pin:false}],['failed or withheld',{phase:'withheld',pin:false}]]){
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
  daily(w,'2027-01-02T06:00:00Z','2027-01-08T06:00:00Z',options);
  w.publish('2027-01-03T06:00:00Z',[['film:z','2027-01-04T06:00:00Z']]);
  await w.pass('2027-01-03T07:00:00Z'); // keeps the pass alive
  w.run("UPDATE notification_pass SET last_success_at='2027-01-09T06:30:00.000Z';");
  w.publish('2027-01-09T06:00:00Z',[['film:a','2027-01-16T05:00:00Z']]);
  await w.pass('2027-01-09T07:00:00Z');
  assert.equal(w.episode('film:a').silent,1,label);
 }
}

// ---- the next episode after an open one; a stored show inside the gap; a stale attachment; late binding ----
{
 const build=async(middle)=>{
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
  daily(w,'2027-01-02T06:00:00Z','2027-01-30T06:00:00Z');
  if(middle)middle(w);
  w.run("UPDATE notification_pass SET last_success_at='2027-01-30T06:30:00.000Z';");
  w.publish('2027-01-31T06:00:00Z',[['film:a','2027-02-02T10:00:00Z']]);
  await w.pass('2027-01-31T07:00:00Z');
  return w;
 };
 assert.equal((await build()).episode('film:a').silent,0);
 const stored=await build(w=>w.publish('2027-01-10T06:00:00Z',[['film:a','2027-01-25T10:00:00Z']],{pin:false}));
 assert.equal(stored.episode('film:a').silent,1,'a stored show between the two keeps the episode');
 const stale=await build(w=>w.publish('2027-01-10T06:00:00Z',[['film:a','2027-01-25T10:00:00Z','4444']],{pin:false}));
 assert.equal(stale.episode('film:a').silent,0,'a stale attachment does not count');
 // A Film with no row but with stored history: silent continuation within 14 days, an episode after them.
 for(const [history,silent] of [['2027-01-20T10:00:00Z',1],['2027-01-05T10:00:00Z',0]]){
  const w=await build(w=>w.publish('2027-01-03T06:00:00Z',[['film:b',history]],{pin:false}));
  w.publish('2027-02-01T06:00:00Z',[['film:b','2027-02-02T10:00:00Z']]);
  await w.pass('2027-02-01T07:00:00Z');
  assert.equal(w.episode('film:b').silent,silent,history);
 }
}

// ---- AIR-1202 (ADR 0314): pruned generations. Stored history also reads airing_history; a pruned generation covers its days by its header; a kept one without shows covers nothing ----
{
 const prune=(w,keep='')=>w.run("DELETE FROM published_epg_document WHERE programme_run_id NOT IN (SELECT programme_run_id FROM published_epg_authority)"+keep+";DELETE FROM published_epg_show WHERE programme_run_id NOT IN (SELECT programme_run_id FROM published_epg_authority)"+keep+";");
 for(const [label,history,silent] of [['no history left',false,0],['history in airing_history',true,1]]){
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
  daily(w,'2027-01-02T06:00:00Z','2027-01-30T06:00:00Z');
  if(history)w.run(insert('airing_history',{channel_id:'h',start_ms:at('2027-01-25T10:00:00Z'),film_id:'tmdb_10',source_tmdb:'10',canonical_film_id:'film:a'}));
  w.run("UPDATE notification_pass SET last_success_at='2027-01-30T06:30:00.000Z';");
  w.publish('2027-01-31T06:00:00Z',[['film:a','2027-02-02T10:00:00Z']]);
  prune(w); // every earlier generation: the days are counted from the headers alone
  await w.pass('2027-01-31T07:00:00Z');
  assert.equal(w.episode('film:a').silent,silent,label);
 }
 // A generation without shows that was never pruned (it has its documents) covers no day: the gap is not reached.
 const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
 for(let day=at('2027-01-02T06:00:00Z');day<=at('2027-01-30T06:00:00Z');day+=D)w.publish(iso(day),[],{pin:false});
 w.run("UPDATE notification_pass SET last_success_at='2027-01-30T06:30:00.000Z';");
 w.publish('2027-01-31T06:00:00Z',[['film:a','2027-02-02T10:00:00Z']]);
 await w.pass('2027-01-31T07:00:00Z');
 assert.equal(w.episode('film:a').silent,1,'show-less kept generations cover nothing');
}

// ---- AIR-1153 (amendment 4): a subscribed Film opens a new episode after 3 covered days; every other Film keeps 14 ----
{
 // film:a and film:b were last listed on 1 January; daily publications cover the days after it. Then both are listed again at `back`.
 const returned=async(back,{setup=()=>{},now='2027-01-06T07:00:00Z'}={})=>{
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z'],['film:b','2027-01-01T21:00:00Z']]);
  daily(w,'2027-01-02T06:00:00Z','2027-01-05T06:00:00Z');
  w.run("UPDATE notification_pass SET last_success_at='2027-01-06T06:30:00.000Z';");
  setup(w);
  w.publish('2027-01-06T06:00:00Z',[['film:a',back],['film:b',back]]);
  return {w,result:await w.pass(now)};
 };
 const bell=w=>w.bell('film:a','2027-01-03T12:00:00Z'); // set during the first (silent) episode, between the shows: the owner's case
 const opened=(await returned('2027-01-05T10:00:00Z',{setup:bell})).w;
 assert.deepEqual([opened.episode('film:a').silent,opened.episode('film:a').episode_at,opened.kinds()],[0,'2027-01-06T06:00:00.000Z',['film:a:anticipated']],'2..4 January are 3 covered days');
 assert.equal(opened.episode('film:b').silent,1,'a Film without a subscription keeps 14');
 const two=(await returned('2027-01-04T10:00:00Z',{setup:bell})).w;
 assert.deepEqual([two.episode('film:a').silent,two.notes()],[1,[]],'2 covered days');
 const off=(await returned('2027-01-05T10:00:00Z',{setup:w=>{bell(w);w.run('DELETE FROM film_anticipation;');}})).w;
 assert.deepEqual([off.episode('film:a').silent,off.notes()],[1,[]],'unsubscribed before the return');
 const watched=(await returned('2027-01-05T10:00:00Z',{setup:w=>{bell(w);w.run(insert('personal_viewing',{film_id:'film:a',viewing_key:'viewing:x',key_basis:'viewing_id',viewing_id:'1',watched_date:'2027-01-04',viewings:1,viewings_certain:1,ratings_at_entry_json:'[null]',rewatch:'unknown',aliases_json:'[]',changes_json:'[]',first_observed_at:'2027-01-04T22:00:00.000Z',observed_at:'2027-01-04T22:00:00.000Z',page:1,rev:1,updated_at:T}));}})).w;
 assert.equal(watched.episode('film:a').silent,1,'a consumed subscription is not active');
 // A bell set after the pass that saw the return: nothing, the show is already listed. The next short gap notifies.
 const late=(await returned('2027-01-05T10:00:00Z')).w;
 late.bell('film:a','2027-01-06T08:00:00Z');
 await late.pass('2027-01-06T09:00:00Z');
 assert.deepEqual([late.episode('film:a').silent,late.notes()],[1,[]]);
 daily(late,'2027-01-07T06:00:00Z','2027-01-08T06:00:00Z');
 late.run("UPDATE notification_pass SET last_success_at='2027-01-09T06:30:00.000Z';");
 late.publish('2027-01-09T06:00:00Z',[['film:a','2027-01-09T10:00:00Z']]);
 await late.pass('2027-01-09T07:00:00Z');
 assert.deepEqual(late.kinds(),['film:a:anticipated']);

 // The old show is still in the window when the next one is listed, in the same pass or in a later one: the gap is between the known shows.
 for(const together of [false,true]){
  const w=await started('2027-01-01T10:00:00Z');
  w.bell('film:a','2027-01-01T11:00:00Z');
  const shows=[['film:a','2027-01-02T20:00:00Z'],['film:a','2027-01-06T10:00:00Z']];
  if(!together){w.publish('2027-01-02T08:00:00Z',[shows[0]]);await w.pass('2027-01-02T09:00:00Z');}
  w.publish('2027-01-03T08:00:00Z',shows);
  await w.pass('2027-01-03T09:00:00Z');
  await w.pass('2027-01-03T10:00:00Z');
  if(together){
   // With no row and no earlier history the Film is simply new.
   assert.deepEqual(w.notes().map(row=>row.episode_at),['2027-01-03T08:00:00.000Z']);
  }else assert.deepEqual(w.notes().map(row=>row.episode_at),['2027-01-02T08:00:00.000Z','2027-01-03T08:00:00.000Z']);
 }
 // Two new shows at once with the gap between them.
 const pair=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z']]);
 pair.bell('film:a','2027-01-01T11:00:00Z');
 pair.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-01T20:00:00Z'],['film:a','2027-01-03T10:00:00Z'],['film:a','2027-01-07T10:00:00Z']]);
 await pair.pass('2027-01-02T09:00:00Z');
 assert.deepEqual([pair.kinds(),pair.episode('film:a').last_show_start_ms],[['film:a:anticipated'],at('2027-01-07T10:00:00Z')]);

 // A gap that the previous rule already passed over (the return is recorded) stays silent after the deploy.
 const past=(await returned('2027-01-05T10:00:00Z')).w;
 past.bell('film:a','2027-01-01T11:00:00Z');
 await past.pass('2027-01-06T08:00:00Z');
 assert.deepEqual([past.episode('film:a').silent,past.notes()],[1,[]]);

 // A rebaseline applies the same length and stays silent.
 const paused=(await returned('2027-01-09T10:00:00Z',{setup:w=>{bell(w);w.run("UPDATE notification_pass SET last_success_at='2027-01-02T06:30:00.000Z';");}}));
 assert.deepEqual([paused.result.mode,paused.w.episode('film:a').episode_at,paused.w.episode('film:a').silent,paused.w.episode('film:b').episode_at,paused.w.notes()],
  ['rebaseline','2027-01-06T07:00:00.000Z',1,'2027-01-01T10:00:00.000Z',[]]);

 // A rebaseline with unreadable subscriptions still silences the return, so no later pass announces it.
 const blind=(await returned('2027-01-09T10:00:00Z',{setup:w=>{bell(w);w.run("UPDATE notification_pass SET last_success_at='2027-01-02T06:30:00.000Z';");w.run('ALTER TABLE personal_viewing RENAME TO held_viewing;');}}));
 assert.deepEqual([blind.result.mode,blind.w.episode('film:a').silent,blind.w.episode('film:a').last_show_start_ms,blind.w.notes()],['rebaseline',1,at('2027-01-09T10:00:00Z'),[]]);

 // Unreadable subscriptions: a Film whose answer depends on them is left untouched and decided later; a shorter gap is written as usual.
 const broken=(await returned('2027-01-05T10:00:00Z',{setup:w=>{bell(w);w.run('ALTER TABLE personal_viewing RENAME TO held_viewing;');}}));
 assert.deepEqual([broken.w.episode('film:a').last_show_start_ms,broken.w.episode('film:b').last_show_start_ms,broken.w.notes()],[at('2027-01-01T20:00:00Z'),at('2027-01-01T21:00:00Z'),[]]);
}

// ---- AIR-1153: `find` stays once per Film ever across short gaps, and a merged Film keeps the subscription's rule ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.predict('10',5,'high');w.bell('film:a','2027-01-01T11:00:00Z');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-02T20:00:00Z']]);
 await w.pass('2027-01-02T09:00:00Z');
 w.merge('film:a','film:b');w.bell('film:b','2027-01-01T11:00:00Z');w.run("DELETE FROM film_anticipation WHERE film_id='film:a';");
 daily(w,'2027-01-03T06:00:00Z','2027-01-05T06:00:00Z');
 w.run("UPDATE notification_pass SET last_success_at='2027-01-06T06:30:00.000Z';");
 w.publish('2027-01-06T06:00:00Z',[['film:b','2027-01-06T10:00:00Z','10']]);
 await w.pass('2027-01-06T07:00:00Z');
 assert.deepEqual(w.notes().map(row=>[row.film_id,row.episode_at.slice(0,10),row.kind]),[['film:a','2027-01-02','anticipated'],['film:a','2027-01-02','find'],['film:b','2027-01-06','anticipated']]);
}

// ---- find once per Film ever; anticipated again in the next episode ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.predict('10',5,'high');w.bell('film:a','2027-01-01T11:00:00Z');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-02T20:00:00Z']]);
 await w.pass('2027-01-02T09:00:00Z');
 daily(w,'2027-01-03T06:00:00Z','2027-01-30T06:00:00Z');
 w.run("UPDATE notification_pass SET last_success_at='2027-01-30T06:30:00.000Z';");
 w.publish('2027-01-31T06:00:00Z',[['film:a','2027-02-02T10:00:00Z']]);
 await w.pass('2027-01-31T07:00:00Z');
 assert.deepEqual(w.notes().map(row=>[row.episode_at.slice(0,10),row.kind]),[['2027-01-02','anticipated'],['2027-01-02','find'],['2027-01-31','anticipated']]);
}

// ---- pause: older than 48 h is a silent rebaseline, 47 h is not; only on a replayed run ----
{
 for(const [hours,mode,expected] of [[47,'normal',['film:b:find']],[49,'rebaseline',[]]]){
  const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-05T10:00:00Z']]);
  w.predict('20',5,'high');
  const now=iso(at('2027-01-01T10:00:00Z')+hours*H);
  w.publish(iso(at(now)-H),[['film:a','2027-01-05T10:00:00Z'],['film:b','2027-01-05T10:00:00Z']],{replayed:false});
  if(mode==='rebaseline'){
   assert.equal((await w.pass(now)).outcome,'awaiting_replay');
   assert.equal(w.state().last_success_at,'2027-01-01T10:00:00.000Z');
   w.run('UPDATE published_epg_generation SET discovery_replayed_at=published_at;');
  }
  assert.equal((await w.pass(now)).mode,mode,String(hours));
  assert.deepEqual(w.kinds(),expected,String(hours));
  assert.equal(w.state().baseline_at,'2027-01-01T10:00:00.000Z');
  await w.pass(iso(at(now)+H));
  assert.deepEqual(w.kinds(),expected,'the next pass announces nothing from the pause');
 }
 // A rebaseline opens a new silent episode where the gap rule is met and keeps the episode otherwise.
 const w=await started('2027-01-01T10:00:00Z',[['film:a','2027-01-01T20:00:00Z'],['film:b','2027-01-05T10:00:00Z']]);
 daily(w,'2027-01-02T06:00:00Z','2027-01-19T06:00:00Z');
 w.publish('2027-01-20T06:00:00Z',[['film:a','2027-01-21T10:00:00Z'],['film:b','2027-01-09T10:00:00Z']]);
 assert.equal((await w.pass('2027-01-20T07:00:00Z')).mode,'rebaseline');
 assert.deepEqual(w.episodes().filter(row=>row.film_id!=='film:z').map(row=>[row.film_id,row.silent,row.episode_at.slice(0,10)]),[['film:a',1,'2027-01-20'],['film:b',1,'2027-01-01']]);
}

// ---- identity: a merge neither reopens an episode nor repeats a reason; the next episode notifies again ----
{
 for(const survivorHadRow of [false,true]){
  const w=await started('2027-01-01T10:00:00Z');
  w.predict('10',5,'high');w.bell('film:a','2027-01-01T11:00:00Z');
  w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-04T10:00:00Z'],...(survivorHadRow?[['film:b','2027-01-03T10:00:00Z']]:[])]);
  await w.pass('2027-01-02T09:00:00Z');
  assert.deepEqual(w.kinds(),['film:a:anticipated','film:a:find']);
  w.merge('film:a','film:b');w.bell('film:b','2027-01-01T11:00:00Z');w.run("DELETE FROM film_anticipation WHERE film_id='film:a';");
  w.predict('20',5,'high'); // the survivor has its own prediction too
  w.publish('2027-01-03T08:00:00Z',[['film:b','2027-01-04T10:00:00Z','10']]);
  await w.pass('2027-01-03T09:00:00Z');
  assert.deepEqual(w.kinds(),['film:a:anticipated','film:a:find'],'no repeat for either id');
  assert.equal(w.episode('film:a'),undefined,'the retired episode row is gone');
  const row=w.episode('film:b');
  assert.deepEqual([row.episode_at,row.silent,row.last_show_start_ms],['2027-01-02T08:00:00.000Z',0,at('2027-01-04T10:00:00Z')]);
  if(survivorHadRow)assert.equal(row.merged_episode_ats,null,'the two episodes had the same identity');
  // The survivor's next episode: anticipated again, find never again, merged values cleared.
  daily(w,'2027-01-04T06:00:00Z','2027-01-30T06:00:00Z');
  w.run("UPDATE notification_pass SET last_success_at='2027-01-30T06:30:00.000Z';");
  w.publish('2027-01-31T06:00:00Z',[['film:b','2027-02-02T10:00:00Z']]);
  await w.pass('2027-01-31T07:00:00Z');
  assert.deepEqual(w.kinds(),['film:a:anticipated','film:a:find','film:b:anticipated']);
  assert.equal(w.episode('film:b').merged_episode_ats,null);
 }
 // Different episode values are kept, and a reason is appended to the family's existing notification.
 const w=await started('2027-01-01T10:00:00Z',[['film:b','2027-01-04T12:00:00Z']]);
 w.bell('film:a','2027-01-01T11:00:00Z');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-04T10:00:00Z'],['film:b','2027-01-04T12:00:00Z']]);
 await w.pass('2027-01-02T09:00:00Z');
 w.merge('film:a','film:b');w.predict('20',5,'high');
 w.publish('2027-01-03T08:00:00Z',[['film:b','2027-01-04T12:00:00Z','20']]);
 await w.pass('2027-01-03T09:00:00Z');
 // film:b was silent from the baseline and holds the maximum start: the combined episode is silent and remembers the other value.
 assert.deepEqual([w.episode('film:b').silent,JSON.parse(w.episode('film:b').merged_episode_ats)],[1,['2027-01-02T08:00:00.000Z']]);
 assert.deepEqual(w.kinds(),['film:a:anticipated']);
}

// ---- overlapping passes add nothing twice ----
{
 const w=await started('2027-01-01T10:00:00Z');
 w.predict('10',5,'high');w.bell('film:a','2027-01-01T11:00:00Z');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-05T10:00:00Z']]);
 await Promise.all([w.pass('2027-01-02T09:00:00Z'),w.pass('2027-01-02T09:00:00Z')]);
 assert.deepEqual([w.kinds(),w.sql('SELECT COUNT(*) n FROM notification')[0].n],[['film:a:anticipated','film:a:find'],1]);
}

// ---- AIR-1071: more than 2000 Films and more than 90 statements; a failed write batch leaves whole Films and the next pass completes the rest ----
{
 // A binding that records each write batch and can fail one of them, as a D1 error would.
 const flaky=(file,{failAt=0}={})=>{
  const db=d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5}),writes=[],sqlOf=new WeakMap();
  const tag=(statement,sql)=>{sqlOf.set(statement,sql);const bind=statement.bind;statement.bind=(...args)=>tag(bind.apply(statement,args),sql);return statement;};
  return {writes,db:{prepare:sql=>tag(db.prepare(sql),sql),batch:async statements=>{
   if(statements.some(item=>/^(INSERT|UPDATE|DELETE)/.test(sqlOf.get(item)))){writes.push(statements.length);if(writes.length===failAt)throw new Error('D1_ERROR: injected');}
   return db.batch(statements);
  }}};
 };
 const run=(binding,now)=>reconcileNotifications({DB:binding.db},{now:at(now),log:()=>{}});
 const numbered=(from,count)=>Array.from({length:count},(_,n)=>['film:'+(from+n),String(from+n)]);
 const add=(w,films)=>w.run(films.map(([id,tmdb])=>insert('film',{id,contract_version:1,updated_at:T})+insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0})).join(''));
 const listed=(films,start)=>films.map(([id,tmdb])=>[id,start,tmdb]);

 // 2100 Films: the baseline inserts and the next pass updates in two statements of one batch.
 const many=world(),films=numbered(10000,2100);
 add(many,films);
 many.publish('2027-01-01T08:00:00Z',listed(films,'2027-01-02T10:00:00Z'));
 const first=flaky(many.file);
 assert.equal((await run(first,'2027-01-01T10:00:00Z')).episodes,2100);
 assert.deepEqual(first.writes,[2]);
 many.publish('2027-01-02T08:00:00Z',listed(films,'2027-01-03T10:00:00Z'));
 const second=flaky(many.file);
 assert.equal((await run(second,'2027-01-02T09:00:00Z')).episodes,2100);
 assert.deepEqual(second.writes,[2]);
 assert.equal(many.sql('SELECT COUNT(*) n FROM film_show_episode WHERE last_show_start_ms='+at('2027-01-03T10:00:00Z'))[0].n,2100);

 // 50 new finds are 150 statements: two batches. The second one fails, then the pass is repeated.
 const w=await started('2027-01-01T10:00:00Z'),finds=numbered(20000,50);
 add(w,finds);
 for(const [,tmdb] of finds)w.predict(tmdb,5,'high');
 w.publish('2027-01-02T08:00:00Z',listed(finds,'2027-01-05T10:00:00Z'));
 const broken=flaky(w.file,{failAt:2});
 const failed=await run(broken,'2027-01-02T09:00:00Z');
 assert.deepEqual([failed.outcome,failed.reason],['failed','D1_ERROR: injected']);
 assert.deepEqual(broken.writes,[90,60]);
 assert.equal(w.state().last_success_at,'2027-01-01T10:00:00.000Z','a partial pass is not recorded');
 const whole=()=>w.sql("SELECT (SELECT COUNT(*) FROM film_show_episode WHERE film_id LIKE 'film:2%') AS episodes,(SELECT COUNT(*) FROM notification) AS notes,(SELECT COUNT(*) FROM notification_reason) AS reasons")[0];
 assert.deepEqual(whole(),{episodes:30,notes:30,reasons:30},'each Film is written whole or not at all');
 const retry=flaky(w.file);
 assert.equal((await run(retry,'2027-01-02T10:00:00Z')).outcome,'ok');
 assert.deepEqual(retry.writes,[60]);
 assert.deepEqual(whole(),{episodes:50,notes:50,reasons:50},'completed, nothing twice');
 assert.equal(w.state().last_success_at,'2027-01-02T10:00:00.000Z');
}

// ---- ADR 0291 amendment 5: the owner's find threshold and gap replace the constants; an ordinary gap below 14 is not taken ----
{
 const own=(w,key,value)=>w.run(insert('owner_setting',{key,value:JSON.stringify(value),revision:1,changed_at:T,changed_by:'owner'}));
 const w=await started('2027-01-01T10:00:00Z',[],w=>own(w,'find.rating',4.2));
 w.predict('10',4.2,'medium');w.predict('20',4.1,'medium');
 w.publish('2027-01-02T08:00:00Z',[['film:a','2027-01-02T20:00:00Z'],['film:b','2027-01-02T21:00:00Z']]);
 await w.pass('2027-01-02T09:00:00Z');
 assert.deepEqual(w.kinds(),['film:a:find']);
 // 14 covered days return a Film by default; an owner's 20 does not, and a stored 3 counts as none.
 for(const [value,silent] of [[null,0],[20,1],[3,0]]){
  const later=await started('2027-01-01T10:00:00Z',[['film:b','2027-01-01T20:00:00Z']],later=>{if(value!==null)own(later,'reminder.gap_days',value);});
  daily(later,'2027-01-02T06:00:00Z','2027-01-15T06:00:00Z');
  later.run("UPDATE notification_pass SET last_success_at='2027-01-16T06:30:00.000Z';");
  later.publish('2027-01-16T06:00:00Z',[['film:b','2027-01-16T10:00:00Z']]);
  await later.pass('2027-01-16T07:00:00Z');
  assert.equal(later.episode('film:b').silent,silent,String(value));
 }
}

// ---- the built Worker: the hourly tick runs the step; a leftover NOTIFICATIONS binding changes nothing ----
{
 const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
 for(const flag of [undefined,'off','on']){
  const w=world(),now=Date.now();
  w.film('film:a','10');
  w.publish(iso(now-H),[['film:a',iso(now+D)]]);
  const waiting=[];
  await worker.scheduled({cron:'0 * * * *',scheduledTime:now},{DB:d1Standin(w.file),NOTIFICATIONS:flag},{waitUntil:promise=>waiting.push(promise)});
  await Promise.allSettled(waiting);
  assert.deepEqual([w.episodes().length,w.state()?1:0],[1,1],String(flag));
 }
}

console.log('notification-reconciler: all sections passed');
