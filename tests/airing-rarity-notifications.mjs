// AIR-1275 / ADR 0322 section 7: the `rare` and `rare_find` reasons of the Notification Center on the real migration chain plus the staged rarity carrier, through the production
// reconciling step, maintenance step, activation and feed readers. Offline scratch sqlite behind the D1 stand-in; no production, provider or network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {reconcileNotifications} from '../src/notification-reconciler.js';
import {maintainAiringRarity} from '../src/airing-rarity-maintenance.js';
import {notificationKinds,inactiveRareFilter,readNotificationGroup,readNotificationGroups,readNotificationSettings,setNotificationRead,setNotificationSetting} from '../src/notification-api.js';
import {CONFIRMATION,activate,parseArgs} from '../scripts/airing-rarity-activate.mjs';
import {addDays} from '../src/airing-rarity.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-rare-notes-'));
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
const FILMS={a:'10',b:'20',c:'30',d:'40',e:'50',f:'60',g:'70',z:'99'};

let worlds=0;
// A world with marked publications for 90 days, a silent baseline at NOW-6h and, unless stated, a completed fill and an activation at NOW-5h.
async function world({carrier=true,activated=true,filled=true,setup=()=>{}}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');
 migratedCopy(file,121);  // the predecessor of 0122: the tables are added below, or absent
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"
  +['A','B'].map(stage=>insert('personal_stage',{stage,state:'open',generation:1,flip_generation:1,updated_at:T})).join('')+(carrier?CARRIER:''));
 let runs=0;
 const w={
  file,run:text=>exec(file,text),
  sql:text=>{const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];},
  db:()=>d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5,batchMeta:true}),
  env:()=>({DB:w.db()}),
  publish(publishedAt,shows=[],{pin=true}={}){
   const run='run-'+(++runs);
   exec(file,insert('published_epg_generation',{programme_run_id:run,phase:'published',published_at:iso(publishedAt),payload_sha256:sha(run),created_at:iso(publishedAt),discovery_replayed_at:iso(publishedAt)})
    +insert('published_epg_document',{programme_run_id:run,kind:'programme',ordinal:0,payload_json:'{}'})
    +shows.map(([film,start],n)=>insert('published_epg_show',{programme_run_id:run,film_id:'tmdb_'+FILMS[film],channel_id:'c'+n,channel:'Name '+n,start_ms:start,end_ms:start+2*H,basis:'discovery',match_reason:'slot',source_tmdb:FILMS[film],canonical_film_id:'film:'+film})).join('')
    +(pin?'UPDATE published_epg_authority SET programme_run_id='+q(run):''));
  },
  history:rows=>exec(file,rows.map(([film,start])=>insert('airing_history',{channel_id:'h-'+film,start_ms:start,end_ms:start+2*H,channel:'H',epg_title:'t',basis:'discovery',film_id:'tmdb_'+FILMS[film],source_tmdb:FILMS[film],canonical_film_id:'film:'+film})).join('')),
  list:film=>w.run(insert('watchlist_film',{film_id:'film:'+film,updated_at:T})),
  predict:(film,rating,confidence='high')=>w.run(insert('prediction_pointer',{film_id:'tmdb_'+FILMS[film],predicted_rating:rating,r2_key:'k',content_sha256:'s',updated_at:T,display_json:JSON.stringify({predictedRating:rating,confidence})},'INSERT OR REPLACE')),
  bell:film=>w.run(insert('film_anticipation',{film_id:'film:'+film,subscribed_at:T,subscribed_on:T.slice(0,10)})),
  // Stale rows: what the fill leaves to the maintenance step for history older than its observed range.
  seed:(...films)=>w.run(films.map(film=>insert('film_airing_rarity',{film_id:'film:'+film,stale:1},'INSERT OR IGNORE')).join('')),
  async pass(now){
   const lines=[];
   const out=await reconcileNotifications(w.env(),{now,log:line=>lines.push(JSON.parse(line))});
   assert.notEqual(out.outcome,'failed',out.reason);
   return out;
  },
  async maintain(now){const out=await maintainAiringRarity(w.env(),{now,log:()=>{}});assert.notEqual(out.outcome,'failed',out.reason);return out;},
  // The hourly invocation order: notifications, then maintenance; the next hour's pass sees the snapshot.
  async hours(now){await w.pass(now);if(carrier)await w.maintain(now+60000);return w.pass(now+H);},
  notes:()=>w.sql('SELECT n.id,n.film_id,n.episode_at,n.read_at,r.kind,r.details_json FROM notification n JOIN notification_reason r ON r.notification_id=n.id ORDER BY n.film_id,n.id,r.kind'),
  kinds:()=>w.notes().map(row=>row.film_id.slice(5)+':'+row.kind).sort(),
  details:(film,kind)=>JSON.parse(w.notes().find(row=>row.film_id==='film:'+film&&row.kind===kind).details_json),
 };
 for(const [film,tmdb] of Object.entries(FILMS))w.run(insert('film',{id:'film:'+film,contract_version:1,updated_at:T})+insert('canonical_revision',{kind:'film',id:'film:'+film,revision:1,updated_at:T},'INSERT OR IGNORE')+insert('film_external_id',{film_id:'film:'+film,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}));
 for(let n=90;n>=1;n--)w.publish(day(n,6),[['z',day(n,6)+3*D]],{pin:false});
 w.publish(NOW-6*H,[['z',NOW+D]]);
 if(carrier&&filled)w.run(insert('film_airing_rarity_state',{id:1,fill_started_at:iso(NOW-7*H),fill_paged_at:iso(NOW-6*H),fill_completed_at:iso(NOW-6*H),strict_from_day:'2026-12-01',early_covered_days:'[]',history_since:'2026-12-01',maintained_published_at:iso(NOW-6*H),last_success_at:iso(NOW-6*H),...(activated?{activated_at:iso(NOW-5*H)}:{})}));
 setup(w);
 assert.equal((await w.pass(NOW-5*H-60000)).mode,'baseline');
 return w;
}
const SHOW=NOW+2*D;
// a: in the Watchlist, last aired 30 days ago. b: outside it, never known, forecast 4.5. c: in the Watchlist, aired 10 days ago. d: in the Watchlist, 6 days of airings. f: watched, in the Watchlist, first known.
const scenario=(w,{extra=[]}={})=>{
 for(const film of ['a','c','d','f'])w.list(film);
 w.history([['a',day(30)],['c',day(10)],...[55,50,45,40,35,30].map(n=>['d',day(n)])]);
 w.seed('a','c','d');
 w.predict('b',4.5);
 w.run(insert('personal_fact',{film_id:'film:f',kind:'watched',value:1,observed_at:T,source:'owner',source_key:'k',observation_id:'a'.repeat(64),rev:1,updated_at:T}));
 w.publish(NOW-H,[['a',SHOW],['b',SHOW+H],['c',SHOW+2*H],['d',SHOW+3*H],['f',SHOW+4*H],...extra]);
};

// ---- rare and rare_find: returned, first known, rewatch; short gap and six days give nothing; one notification per episode with aggregated reasons ----
{
 const w=await world();
 scenario(w);
 const first=await w.hours(NOW);
 assert.equal(first.outcome,'ok');
 assert.deepEqual(w.kinds(),['a:rare','b:find','b:rare_find','f:rare']);
 assert.deepEqual([w.details('a','rare').previousDay,w.details('a','rare').startDay,w.details('a','rare').coveredDays],['2027-01-30','2027-03-01',29]);
 assert.deepEqual([w.details('b','rare_find').previousDay,w.details('b','rare_find').predictedRating],[null,4.5]);
 assert.equal(w.sql('SELECT COUNT(*) n FROM notification')[0].n,3,'b: one notification, two reasons');
 // Retry and restart add nothing; a read notification stays read.
 const id=w.notes().find(row=>row.film_id==='film:a').id;
 await setNotificationRead(w.env(),id,true,{nowMs:NOW+2*H});
 const before=JSON.stringify(w.notes());
 await w.hours(NOW+3*H);
 assert.equal(JSON.stringify(w.notes()),before);

 // Feed: own types and groups, never folded into `find`.
 const options={nowMs:NOW+5*H,displayTitles:async()=>({titles:{}}),readAvailability:async()=>({status:'unavailable'})};
 const feed=await readNotificationGroups(w.env(),options);
 assert.deepEqual(feed.groups.map(group=>[group.key,group.count]).sort(),[['find',1],['rare',2]]);
 assert.deepEqual([feed.types.rare.total,feed.types.rare_find.total,feed.types.find.total],[2,1,1]);
 const rare=await readNotificationGroups(w.env(),{...options,type:'rare_find'});
 assert.deepEqual(rare.groups.map(group=>[group.key,group.kind,group.items[0].rare.kind,group.items[0].rare.predictedRating]),[['rare_find','rare_find','rare_find',4.5]]);
 assert.deepEqual(rare.groups[0].items[0].also,[{kind:'find'}]);
 assert.equal((await readNotificationGroup(w.env(),'rare',options)).items.length,2);
 assert.deepEqual(await notificationKinds(w.env()),['anticipated','find','person','rare','rare_find']);
 assert.equal(await inactiveRareFilter(w.env(),'rare','rare_find'),false);
 assert.deepEqual((await readNotificationSettings(w.env())).settings.map(row=>[row.kind,row.enabled]).slice(3),[['rare',true],['rare_find',true]]);
}

// ---- the episode that the 3-day anticipated gap opens gets no rare reason; `find` is once ever and does not suppress `rare_find`; a late prediction appends to the same notification ----
{
 const w=await world({setup:w=>{w.list('c');w.history([['c',day(5)],['e',day(30)],['g',day(40)]]);w.seed('c','e','g');w.bell('c');w.predict('e',5);
  w.run(insert('notification',{id:1,film_id:'film:e',episode_at:T,created_at:T})+insert('notification_reason',{notification_id:1,kind:'find',subject_id:'',added_at:T,details_json:'{}'}));}});
 w.publish(NOW-H,[['c',SHOW],['e',SHOW+H],['g',SHOW+2*H]]);
 await w.hours(NOW);
 assert.deepEqual(w.kinds(),['c:anticipated','e:find','e:rare_find']);
 w.predict('g',4.5);
 await w.hours(NOW+2*H);
 assert.deepEqual(w.kinds(),['c:anticipated','e:find','e:rare_find','g:find','g:rare_find']);
 // A Film that moves into the Watchlist is not told twice about one episode: one class.
 w.list('g');
 await w.hours(NOW+4*H);
 assert.ok(!w.kinds().includes('g:rare'));
}

// ---- settings: off gives nothing; on again only later episodes; before activation and without a fill nothing, and no setting ----
{
 const off=await world({setup:w=>{w.list('a');w.history([['a',day(30)]]);w.seed('a');}});
 await setNotificationSetting(off.env(),'rare',false,{nowMs:NOW-4*H});
 off.publish(NOW-H,[['a',SHOW]]);
 await off.hours(NOW);
 await setNotificationSetting(off.env(),'rare',true,{nowMs:NOW+2*H});
 await off.hours(NOW+3*H);
 assert.deepEqual(off.kinds(),[],'no backfill after a re-enable');
 for(const options of [{activated:false},{filled:false}]){
  const w=await world(options);
  w.list('a');w.history([['a',day(30)]]);if(options.activated===false)w.seed('a');
  w.publish(NOW-H,[['a',SHOW]]);
  await w.hours(NOW);
  assert.deepEqual(w.kinds(),[]);
  assert.deepEqual(await notificationKinds(w.env()),['anticipated','find','person']);
  assert.equal(await inactiveRareFilter(w.env(),'rare',null),true,'the routes refuse the type');
 }
}

// ---- activation is silent: the episodes of before it are never announced ----
{
 const w=await world({activated:false,setup:w=>{w.list('a');w.history([['a',day(30)]]);w.seed('a');}});
 w.publish(NOW-4*H,[['a',SHOW]]);
 await w.hours(NOW-3*H);
 const adapter={all:async(sql,params=[])=>(await w.db().prepare(sql).bind(...params).all()).results,get:async(sql,params=[])=>w.db().prepare(sql).bind(...params).first(),run:async sql=>{w.run(sql);},executeRenderedResults:async()=>assert.fail('no batch')};
 assert.equal((await activate(adapter,{clock:()=>NOW})).outcome,'ready');
 assert.equal((await activate(adapter,{apply:true,clock:()=>NOW})).outcome,'activated');
 assert.deepEqual([(await activate(adapter,{apply:true,clock:()=>NOW+H})).outcome,w.sql('SELECT activated_at FROM film_airing_rarity_state')[0].activated_at],['already_active',iso(NOW)]);
 await w.hours(NOW+H);
 assert.deepEqual(w.kinds(),[]);
 assert.deepEqual(parseArgs(['--apply','--confirm',CONFIRMATION]),{apply:true});
 assert.throws(()=>parseArgs(['--apply']));
}

// ---- unknown or unavailable rarity gives no reason; other kinds go on ----
{
 const stale=await world({setup:w=>{w.list('a');w.history([['a',day(30)]]);w.seed('a');w.predict('b',5);}});
 stale.publish(NOW-H,[['a',SHOW],['b',SHOW+H]]);
 await stale.hours(NOW);
 assert.deepEqual(stale.kinds(),['a:rare','b:find','b:rare_find']);
 for(const [name,breakIt] of [['stale row',w=>w.run('UPDATE film_airing_rarity SET stale=1')],['refill',w=>w.run('UPDATE film_airing_rarity_state SET needs_refill=1')],['repair',w=>w.run("UPDATE film_airing_rarity_state SET repair_run='r'")],['unreadable',w=>w.run('ALTER TABLE film_airing_rarity RENAME COLUMN held_state TO held')]]){
  const w=await world({setup:w=>{w.list('a');w.history([['a',day(30)]]);w.seed('a');w.predict('b',5);}});
  w.publish(NOW-H,[['a',SHOW],['b',SHOW+H]]);
  await w.pass(NOW);await w.maintain(NOW+60000);
  breakIt(w);
  const out=await w.pass(NOW+H);
  assert.deepEqual(w.kinds(),['b:find'],name);
  if(name!=='stale row')assert.ok(out.skipped.includes('rare'),name);
 }
}

// ---- the gap boundary (13 and 14 covered days), five airing days, and a merge not yet folded in ----
{
 const w=await world({setup:w=>{for(const film of ['a','c','d'])w.list(film);w.history([['a',day(15)],['c',day(14)],...[55,50,45,40,35].map(n=>['d',day(n)])]);w.seed('a','c','d');}});
 w.publish(NOW-H,[['a',SHOW],['c',SHOW+H],['d',SHOW+2*H]]);
 await w.hours(NOW);
 assert.deepEqual(w.kinds(),['a:rare','d:rare']);
 assert.deepEqual([w.details('a','rare').coveredDays,w.details('d','rare').coveredDays],[14,34]);

 const merged=await world({setup:w=>{w.list('a');w.history([['a',day(30)],['g',day(40)]]);w.seed('a','g');}});
 merged.publish(NOW-H,[['a',SHOW]]);
 await merged.pass(NOW);await merged.maintain(NOW+60000);
 merged.run(insert('film_redirect',{from_id:'film:g',to_film_id:'film:a',at:T})+"DELETE FROM film_external_id WHERE film_id='film:g';");
 await merged.pass(NOW+H);
 assert.deepEqual(merged.kinds(),[],'a survivor with an unfolded row is unknown');
 await merged.maintain(NOW+H+60000);await merged.pass(NOW+2*H);await merged.pass(NOW+3*H);
 assert.deepEqual(merged.kinds(),['a:rare']);
}

// ---- tables absent: the existing behaviour, with no rare kind anywhere ----
{
 const outcome=async options=>{
  const w=await world(options);
  for(const film of ['a','f'])w.list(film);
  w.predict('b',4.5);w.bell('a');
  w.publish(NOW-H,[['a',SHOW],['b',SHOW+H],['f',SHOW+2*H]]);
  await w.hours(NOW);
  return w;
 };
 const absent=await outcome({carrier:false}),dormant=await outcome({activated:false});
 assert.deepEqual(absent.notes(),dormant.notes());
 assert.deepEqual(absent.kinds(),['a:anticipated','b:find']);
 assert.deepEqual(await notificationKinds(absent.env()),['anticipated','find','person']);
 const feed=await readNotificationGroups(absent.env(),{nowMs:NOW+H,displayTitles:async()=>({titles:{}}),readAvailability:async()=>({status:'unavailable'})});
 assert.deepEqual(Object.keys(feed.types),['person','anticipated','find']);
 assert.ok(feed.groups.every(group=>group.items.every(item=>!('rare' in item))));
}

console.log('airing-rarity-notifications: ok');
