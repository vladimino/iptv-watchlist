// AIR-1041 (ADR 0284, implementation item 1): the «Программа» window read (readGuideWindow) on the real migration chain: the 168 h window parameter, the effective rows of ADR 0267, the accepted shows, the epoch,
// one batch while a writer moves, and query plans. Offline scratch sqlite; nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {AVAILABILITY_WINDOW_STATEMENTS,GUIDE_WINDOW_FUTURE_MS,availabilityWindowRange,readAvailabilityWindow,readGuideEpoch,readGuideWindow} from '../src/availability-reader.js';
import {effectiveParams,effectiveRows,resolveCarryOver} from '../src/published-epg.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-guide-window-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const AT='2026-12-22T10:00:00.000Z',NOW=Date.parse('2026-12-22T15:00:00Z'),H=3600000,OLD='run-0',RUN='run-1';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
function counted(file,hooks={}){
 const db=d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5}),trips=[];
 const wrap=(sql,params)=>{
  assert.ok(Buffer.byteLength(sql)<=100000,'statement text over 100 KB');
  const bound=()=>db.prepare(sql).bind(...params),call=kind=>async()=>{await hooks.before?.(trips.length);trips.push([{sql,params}]);return bound()[kind]();};
  return {sql,params,bound,first:call('first'),all:call('all')};
 };
 return {trips,DB:{
  prepare:sql=>({bind:(...params)=>wrap(sql,params),first:()=>wrap(sql,[]).first(),all:()=>wrap(sql,[]).all()}),
  async batch(list){await hooks.before?.(trips.length);trips.push(list.map(({sql,params})=>({sql,params})));return db.batch(list.map(item=>item.bound()));},
 }};
}
let worlds=0;
// `carry`: run-0 exists and completed its replay; `replayed`: the pinned run run-1 did.
function world({replayed=true,carry=false,oldReplayed=true}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite'),sql=[];
 migratedCopy(file);
 const w={
  file,
  film(id,claims=[],{runtime=null}={}){
   sql.push(insert('film',{id,contract_version:1,updated_at:AT},'INSERT OR IGNORE'),insert('canonical_revision',{kind:'film',id,revision:1,updated_at:AT},'INSERT OR IGNORE'));
   for(const [scheme,value] of claims)sql.push(insert('film_external_id',{film_id:id,scheme,value,trusted:1,conflicting:0},'INSERT OR IGNORE'));
   if(runtime!==null)sql.push(insert('film_metadata',{film_id:id,schema_version:1,runtime,genres_json:'[]',payload_json:'{}',updated_at:AT},'INSERT OR IGNORE'));
  },
  redirect(from,to){sql.push(insert('film_redirect',{from_id:from,to_film_id:to,at:AT},'INSERT OR IGNORE'));},
  show(canon,channel,start,{end=start+2*H,tmdb=null,lid=null,run=RUN,basis='discovery',storage=lid??(tmdb?'tmdb_'+tmdb:'none'),reason='slot'}={}){
   sql.push(insert('published_epg_show',{programme_run_id:run,film_id:storage,channel_id:channel,channel:'Name '+channel,start_ms:start,end_ms:end,basis,match_reason:reason,source_lid:lid,source_tmdb:tmdb,canonical_film_id:canon}));
  },
  member(filmId,run=RUN){sql.push(insert('published_epg_member',{programme_run_id:run,kind:'watchlist',ordinal:0,film_id:filmId}));},
  close(){
   const generation=(run,created,mark)=>insert('published_epg_generation',{programme_run_id:run,phase:'published',published_at:created,payload_sha256:sha(run),created_at:created,discovery_replayed_at:mark});
   exec(file,["BEGIN;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",
    ...(carry?[generation(OLD,'2026-12-21T10:00:00.000Z',oldReplayed?AT:null)]:[]),generation(RUN,AT,replayed?AT:null),
    "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+RUN+"',generation=5;",...sql,'COMMIT;'].join('\n'));
   return w;
  },
  read:(options={})=>readGuideWindow({DB:counted(file).DB},{nowMs:NOW,...options}),
 };
 return w;
}
const keys=shows=>shows.map(show=>[show.channelId,(show.startMs-NOW)/H,show.filmId]);

// ---- 1. The window parameter: 72 h back to 168 h ahead, to the millisecond; every other caller keeps 24 h ----
{
 assert.equal(GUIDE_WINDOW_FUTURE_MS,7*24*H);
 assert.match(fs.readFileSync('src/sources.js','utf8'),/EPG_RETAIN_FUTURE_MS=7\*24\*3600000;/,'the stored horizon the section reads');
 assert.deepEqual(availabilityWindowRange(NOW),{fromMs:NOW-72*H,toMs:NOW+24*H,archiveMs:72*H,soonMs:24*H});
 assert.deepEqual(availabilityWindowRange(NOW,{futureMs:GUIDE_WINDOW_FUTURE_MS}),{fromMs:NOW-72*H,toMs:NOW+168*H,archiveMs:72*H,soonMs:24*H});
 const w=world();
 w.film('film:a',[['tmdb','101']]);w.film('film:far',[['tmdb','202']]);
 for(const [i,start] of [NOW-72*H-1,NOW-72*H,NOW+168*H-1,NOW+168*H].entries())w.show('film:a','c'+i,start,{tmdb:'101'});
 w.show('film:far','c9',NOW+72*H,{tmdb:'202'});
 w.close();
 const out=await w.read();
 assert.deepEqual([out.status,out.reasons,out.window],['ok',[],{fromMs:NOW-72*H,toMs:NOW+168*H}]);
 assert.deepEqual(out.shows.map(show=>show.startMs),[NOW-72*H,NOW+72*H,NOW+168*H-1]);
 assert.equal(out.films.find(film=>film.filmId==='film:far').availability.state,'unavailable','a show beyond 24 h does not make a Film soon');
 const other=await readAvailabilityWindow({DB:d1Standin(w.file)},{nowMs:NOW});
 assert.deepEqual([other.window,other.shows,other.epoch,other.films.map(film=>film.filmId)],[{fromMs:NOW-72*H,toMs:NOW+24*H},undefined,undefined,['film:a']]);
}

// ---- 2. Shows: identity, dedupe, order, refused and unattached rows ----
{
 const w=world();
 w.film('film:a',[['tmdb','101'],['letterboxd','AAA1']],{runtime:100});w.film('film:old');w.redirect('film:old','film:a');w.film('film:b',[['tmdb','202']]);
 w.show('film:old','c1',NOW-H,{tmdb:'101'});w.show('film:a','c1',NOW-H,{lid:'AAA1',basis:'watchlist',reason:'title_duration',end:null}); // one slot, two storage keys, one survivor
 w.show('film:b','c1',NOW-H,{tmdb:'202'}); // two survivors at one slot
 w.show('film:a','c2',NOW-H,{tmdb:'101'});w.show('film:b','c0',NOW+H,{tmdb:'202'});
 w.show('film:b','c3',NOW+2*H,{tmdb:'999'}); // refused: not a claim of film:b
 w.show(null,'c4',NOW+2*H,{tmdb:'888'}); // unattached
 w.close();
 const out=await w.read();
 assert.deepEqual([out.status,out.reasons],['partial',['unbound_rows','stale_binding']]);
 assert.deepEqual(keys(out.shows),[['c1',-1,'film:a'],['c1',-1,'film:b'],['c2',-1,'film:a'],['c0',1,'film:b']]);
 assert.deepEqual(out.shows[0],{filmId:'film:a',channelId:'c1',channel:'Name c1',startMs:NOW-H,endMs:null,matchReason:'title_duration',basis:'watchlist'},'the non-discovery row stands for the slot');
 assert.deepEqual(out.films.map(film=>[film.filmId,film.runtimeMinutes]).sort(),[['film:a',100],['film:b',null]]);
 assert.equal(out.statements,AVAILABILITY_WINDOW_STATEMENTS);
}

// ---- 3. Carry-over (ADR 0267): the shared predicate row for row, off once marked, and the identity of carried Films ----
{
 const build=options=>{
  const w=world({carry:true,...options});
  for(const n of ['1','2','3','4','5','6'])w.film('film:'+n,[['tmdb',n],['letterboxd','L'+n]]);
  w.show('film:1','c1',NOW+H,{tmdb:'1'});
  w.show('film:2','c2',NOW+H,{tmdb:'2',run:OLD}); // carried
  w.show('film:3','c1',NOW+H,{tmdb:'3',run:OLD}); // the pinned run holds the slot
  w.show('film:4','c4',NOW+H,{tmdb:'4',run:OLD,basis:'watchlist'}); // never carried
  w.show('film:5','c5',NOW+H,{lid:'L5',run:OLD}); // not a catalog key
  w.show('film:6','c6',NOW+H,{tmdb:'6',run:OLD});w.member('L6'); // a member of the pinned run by its trusted claim
  w.show('film:2','c7',NOW+100*H,{tmdb:'2',run:OLD}); // carried beyond 24 h
  return w.close();
 };
 const w=build({replayed:false}),env={DB:d1Standin(w.file)};
 const out=await w.read();
 assert.deepEqual([out.status,out.reasons],['partial',['replay_not_complete']]);
 assert.deepEqual(keys(out.shows),[['c1',1,'film:1'],['c2',1,'film:2'],['c7',100,'film:2']]);
 const carry=await resolveCarryOver(env,RUN);assert.equal(carry,OLD);
 const effective=(await env.DB.prepare('SELECT s.channel_id AS c,s.start_ms AS t FROM published_epg_show s WHERE '+effectiveRows('s')+" AND (s.programme_run_id=? OR s.basis='discovery') ORDER BY s.start_ms,s.channel_id").bind(...effectiveParams(RUN,carry),RUN).all()).results;
 assert.deepEqual(out.shows.map(show=>[show.channelId,show.startMs]),effective.map(row=>[row.c,row.t]),'row for row the Finds rule');
 assert.deepEqual(JSON.parse(out.epoch),[RUN,5,OLD,false]);
 assert.deepEqual(await readGuideEpoch(env),{status:'ok',http:200,epoch:out.epoch});
 exec(w.file,"UPDATE published_epg_generation SET discovery_replayed_at='"+AT+"' WHERE programme_run_id='"+RUN+"';");
 const marked=await w.read();
 assert.deepEqual([marked.status,keys(marked.shows),JSON.parse(marked.epoch)],['ok',[['c1',1,'film:1']],[RUN,5,null,true]]);
 assert.equal((await readGuideEpoch(env)).epoch,marked.epoch);
 const none=await build({replayed:false,oldReplayed:false}).read();
 assert.deepEqual([keys(none.shows),JSON.parse(none.epoch)],[[['c1',1,'film:1']],[RUN,5,null,false]],'no marked predecessor, no carry-over');
}

// ---- 4. One snapshot: the pinned run and the carry run are taken inside the batch ----
{
 const w=world({carry:true,replayed:false});
 w.film('film:1',[['tmdb','1']]);w.film('film:2',[['tmdb','2']]);
 w.show('film:1','c1',NOW+H,{tmdb:'1'});w.show('film:2','c2',NOW+H,{tmdb:'2',run:OLD});
 w.close();
 const move="BEGIN;UPDATE published_epg_generation SET discovery_replayed_at='"+AT+"' WHERE programme_run_id='"+RUN+"';UPDATE published_epg_authority SET generation=6;COMMIT;";
 const seen=[];
 for(let at=0;at<3;at++){
  const file=path.join(root,'t-'+at+'.sqlite');fs.copyFileSync(w.file,file);
  const db=counted(file,{before:index=>{if(index===at)exec(file,move);}}),out=await readGuideWindow({DB:db.DB},{nowMs:NOW});
  assert.deepEqual(db.trips.map(trip=>trip.length),[1,1,AVAILABILITY_WINDOW_STATEMENTS-2],'the shared gate, then one batch');
  assert.deepEqual([out.marker.generation,out.shows.length],out.marker.generation===5?[5,2]:[6,1],'writer before trip '+at);
  assert.ok(db.trips.flat().every(({sql})=>/^SELECT /.test(sql)),'reads only');
  seen.push(out.marker.generation);
 }
 assert.deepEqual(seen,[6,6,6]);

 // ---- 5. Unavailable ----
 const refused=async(edit,options={})=>{const file=path.join(root,'u-'+(worlds++)+'.sqlite');fs.copyFileSync(w.file,file);if(edit)exec(file,edit);const env={DB:d1Standin(file)},out=await readGuideWindow(env,{nowMs:NOW,...options});return [out.http,out.reason,out.shows,out.films.length,edit?(await readGuideEpoch(env)).reason:undefined];};
 assert.deepEqual(await refused('UPDATE published_epg_authority SET programme_run_id=NULL;'),[503,'no_published_generation',undefined,0,'no_published_generation']);
 assert.deepEqual(await refused("UPDATE published_epg_authority SET mode='r2';"),[503,'published_marker_invalid',undefined,0,'published_marker_invalid']);
 assert.deepEqual((await refused(null,{rowMax:1})).slice(0,2),[503,'window_truncated']);
 assert.deepEqual((await refused("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;")).slice(0,2),[503,'film_person_held']);
 assert.equal((await readGuideEpoch({})).reason,'canonical_read_unavailable');

 // ---- 6. Query plans on the real migration chain: the show table and the identity tables are only sought ----
 const db=counted(w.file);await readGuideWindow({DB:db.DB},{nowMs:NOW});await readGuideEpoch({DB:db.DB});
 const statements=db.trips.slice(2).flat(),plans=d1Standin(w.file,{exprDepth:100});
 assert.equal(statements.length,AVAILABILITY_WINDOW_STATEMENTS-2+1);
 for(const {sql,params} of statements){
  let at=0;const bound=sql.replace(/\?/g,()=>q(params[at++]));
  const plan=(await plans.prepare('EXPLAIN QUERY PLAN '+bound).all()).results.map(row=>row.detail);
  const scans=plan.filter(line=>/\bSCAN (s|o|published_epg_\w+|film|film_external_id|film_redirect|film_identity_evidence|film_metadata|e|x|r)\b/.test(line));
  // AIR-1102: the one deliberate scan is the whole film_redirect table (a handful of rows), read once and cut in JS.
  assert.deepEqual(scans.map(line=>line.replace(/^[^S]*/,'')),sql.startsWith('SELECT from_id AS source')?['SCAN film_redirect']:[],sql.slice(0,120)+'\n'+plan.join('\n'));
  if(/s\.source_lid AS sourceLid/.test(sql))assert.ok(plan.some(line=>/SEARCH s USING INDEX published_epg_show_by_generation \(programme_run_id=\? AND start_ms>\? AND start_ms<\?\)/.test(line)),plan.join('\n'));
 }
}
console.log('guide-window: all sections passed');
