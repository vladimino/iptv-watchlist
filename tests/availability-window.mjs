// AIR-997 (ADR 0248 and ADR 0271, amendments of 22 December 2026): readAvailabilityWindow, the whole product window of the pinned run read as one D1 batch. Its contract and honest states, a differential run
// against readAvailabilityByFilm on random identity worlds, the recorded production size under the D1 limits, and one snapshot while a writer moves. Offline scratch sqlite over the whole migration chain;
// nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {AVAILABILITY_WINDOW_ROW_MAX,AVAILABILITY_WINDOW_STATEMENTS,availabilitySortKey,negateAvailability,readAvailabilityByFilm,readAvailabilityWindow} from '../src/availability-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-availability-window-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const AT='2026-12-22T10:00:00.000Z',NOW=Date.parse('2026-12-22T15:00:00Z'),H=3600000,RUN='run-1';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
// The limits of D1 that a statement can meet (https://developers.cloudflare.com/d1/platform/limits/).
const D1={binds:100,bytes:2_000_000,sql:100_000,exprDepth:100,compoundSelect:5};
// A D1 binding that enforces them and records the round trips: one entry per call, a batch being one.
function counted(file,hooks={}){
 const db=d1Standin(file,{maxBinds:D1.binds,exprDepth:D1.exprDepth,compoundSelect:D1.compoundSelect}),trips=[];
 const wrap=(sql,params)=>{
  assert.ok(Buffer.byteLength(sql)<=D1.sql,'statement text over 100 KB');
  for(const value of params)assert.ok(typeof value!=='string'||Buffer.byteLength(value)<=D1.bytes,'bound value over 2 MB');
  const bound=()=>db.prepare(sql).bind(...params),call=kind=>async()=>{await hooks.before?.(trips.length);trips.push([{sql,params}]);return bound()[kind]();};
  return {sql,params,bound,first:call('first'),all:call('all')};
 };
 return {trips,DB:{
  prepare:sql=>({bind:(...params)=>wrap(sql,params),first:()=>wrap(sql,[]).first(),all:()=>wrap(sql,[]).all()}),
  async batch(list){
   await hooks.before?.(trips.length);trips.push(list.map(({sql,params})=>({sql,params})));
   const answers=await db.batch(list.map(item=>item.bound()));
   for(const answer of answers)for(const row of answer.results)for(const value of Object.values(row))assert.ok(typeof value!=='string'||value.length<=D1.bytes,'returned value over 2 MB');
   return answers;
  },
 }};
}
let worlds=0;
// `replayed:false` leaves the ADR 0267 mark of the pinned run empty.
function world({replayed=true}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite'),sql=[];let n=0;
 migratedCopy(file);
 const w={
  file,sql,
  film(id,claims=[],{runtime=null}={}){
   sql.push(insert('film',{id,contract_version:1,updated_at:AT},'INSERT OR IGNORE'),insert('canonical_revision',{kind:'film',id,revision:1,updated_at:AT},'INSERT OR IGNORE'));
   for(const [scheme,value,trusted=1,conflicting=0] of claims)sql.push(insert('film_external_id',{film_id:id,scheme,value,trusted,conflicting},'INSERT OR IGNORE'));
   if(runtime!==null)sql.push(insert('film_metadata',{film_id:id,schema_version:1,runtime,genres_json:'[]',payload_json:'{}',updated_at:AT},'INSERT OR IGNORE'));
  },
  redirect(from,to){sql.push(insert('film_redirect',{from_id:from,to_film_id:to,at:AT},'INSERT OR IGNORE'));},
  retire(film,movie){sql.push(insert('tmdb_retirement_decision',{request_id:'r'+(n++),film_id:film,kind:'retire',lid:'L1',movie_id:movie,tv_id:String(900000+n),evidence_json:'{}',confirmation_json:JSON.stringify({by:'owner',at:AT,source:'test'}),origin:'owner_request',payload_json:'{}',recorded_at:AT}));},
  evidence(film,lid,movie,polarity){const key=sha('e'+(n++));sql.push(insert('film_identity_evidence',{evidence_key:key,film_id:film,subject_kind:'letterboxd_lid',subject_value:lid,relation:'same_work',object_kind:'tmdb_movie',object_value:movie,polarity,route:'ratings_diary',method:polarity==='restricts'?'title_year_search':'page_check',source_root:sha('root'+key),observed_at:AT,origin:'live',request_id:'q'+key,recorded_at:AT}));},
  show(canon,start,end,{lid=null,tmdb=null,run=RUN}={}){sql.push(insert('published_epg_show',{programme_run_id:run,film_id:lid??(tmdb?'tmdb_'+tmdb:'none'),channel_id:'c'+(n++),start_ms:Math.round(start),end_ms:end===null?null:Math.round(end),basis:'discovery',source_lid:lid,source_tmdb:tmdb,canonical_film_id:canon}));},
  close(){
   exec(file,["BEGIN;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",
    insert('published_epg_generation',{programme_run_id:RUN,phase:'published',published_at:AT,payload_sha256:sha('p'),created_at:AT,discovery_replayed_at:replayed?AT:null}),
    "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+RUN+"',generation=5;",...sql,'COMMIT;'].join('\n'));
   return w;
  },
  read:(options={})=>readAvailabilityWindow({DB:counted(file).DB},{nowMs:NOW,...options}),
 };
 return w;
}
const tmdb=(value,...flags)=>['tmdb',value,...flags],lid=(value,...flags)=>['letterboxd',value,...flags];
const statesOf=films=>Object.fromEntries(films.filter(film=>film.availability.state!=='unavailable').map(film=>[film.filmId,film.availability.state]));

// ---- 1. Complete: grouping by the resolved survivor, the window, the runtime, the whole list ----
{
 const w=world();
 w.film('film:a',[tmdb('101'),lid('AAA1')],{runtime:100});w.film('film:mid');w.film('film:old');w.redirect('film:old','film:mid');w.redirect('film:mid','film:a');
 w.film('film:b',[tmdb('202')]);w.film('film:c',[tmdb('303')]);w.film('film:late',[tmdb('404')]);w.film('film:edge',[tmdb('606')]);w.film('film:busy',[tmdb('505')]);
 w.show('film:old',NOW-H/2,NOW-H/2,{lid:'AAA1',tmdb:'101'}); // no usable EPG end, two hops from the survivor: the survivor's runtime decides
 w.show('film:a',NOW+30*H,NOW+31*H,{tmdb:'101'}); // outside the window
 w.show('film:b',NOW-3*H,NOW-H,{tmdb:'202'});
 w.show('film:c',NOW-72*H-1,NOW-71*H,{tmdb:'303'}); // one millisecond before the window
 w.show('film:edge',NOW+24*H,NOW+25*H,{tmdb:'606'}); // the first instant after it
 w.show('film:late',NOW+24*H-1,null,{tmdb:'404'}); // the last instant of the window
 for(let i=0;i<60;i++)w.show('film:busy',NOW+(i+1)*H/10,NOW+(i+20)*H/10,{tmdb:'505'});
 w.show('film:busy',NOW-5*H,NOW-3*H,{tmdb:'505'});
 w.show('film:b',NOW-2*H,NOW-H,{tmdb:'202',run:'run-0'}); // another run
 w.close();
 const out=await w.read();
 assert.deepEqual([out.status,out.http,out.reasons,out.incompleteFilms],['ok',200,[],[]]);
 assert.deepEqual([out.marker.programmeRunId,out.marker.generation,out.asOf,out.window],[RUN,5,NOW,{fromMs:NOW-72*H,toMs:NOW+24*H}]);
 assert.deepEqual(statesOf(out.films),{'film:b':'available','film:busy':'available','film:a':'soon','film:late':'soon'});
 const a=out.films.find(film=>film.filmId==='film:a');
 assert.deepEqual([a.storedFilmIds,a.coverage,a.runtimeMinutes,a.availability.appearsAt],[['film:old'],'known_only',100,NOW-H/2+100*60000],'the runtime is the survivor\'s, across the whole chain');
 assert.deepEqual(out.films.map(film=>film.filmId),['film:busy','film:b','film:a','film:late'],'the availability order of decision 10');
 assert.equal(out.statements,AVAILABILITY_WINDOW_STATEMENTS);
 const later=await w.read({nowMs:NOW+500*H,asOfMs:NOW});
 assert.deepEqual([later.asOf,statesOf(later.films)],[NOW,statesOf(out.films)],'a pinned asOf decides, not the wall now');
}

// ---- 2. Incomplete: each reason alone. The known states stay ----
{
 const base=options=>{const w=world(options);w.film('film:a',[tmdb('101'),lid('AAA1')]);w.film('film:b',[tmdb('202')]);w.show('film:a',NOW-3*H,NOW-H,{lid:'AAA1',tmdb:'101'});w.show('film:b',NOW+H,NOW+3*H,{tmdb:'202'});return w;};
 const known={'film:a':'available','film:b':'soon'},film=(out,id)=>out.films.find(item=>item.filmId===id);
 let w=base({replayed:false}).close(),out=await w.read();
 assert.deepEqual([out.status,out.reasons,statesOf(out.films)],['partial',['replay_not_complete'],known],'a run that has not completed its replay proves no absence');

 w=base();w.show(null,NOW-9*H,NOW-7*H,{tmdb:'101'});out=await w.close().read();
 assert.deepEqual([out.status,out.reasons,statesOf(out.films)],['partial',['unbound_rows'],known]);
 assert.deepEqual([film(out,'film:a').reasons,film(out,'film:b').reasons],[['unbound_rows'],[]],'only the survivor that owns the reference is incomplete itself');
 assert.equal(availabilitySortKey(film(out,'film:a')),null,'an incomplete Film has no sort value');
 assert.deepEqual(negateAvailability(out.films,['film:a','film:x']),[{filmId:'film:x',knownPositive:false,coverage:'incomplete'}],'a known show is a known positive, whatever the coverage');
 w=base();w.show(null,NOW-9*H,NOW-7*H,{tmdb:'999'});out=await w.close().read();
 assert.deepEqual([out.status,out.reasons,out.films.some(item=>item.partial)],['partial',['unbound_rows'],false],'an unattached row of an unknown Film');
 for(const ref of [{tmdb:'101'},{lid:'AAA1'}]){
  w=base();w.show(null,NOW-90*H,NOW-89*H,ref);out=await w.close().read();
  assert.deepEqual([out.status,out.reasons,film(out,'film:a').reasons,film(out,'film:b').reasons],['ok',[],['unbound_rows'],[]],'the probe of decision 7 covers the whole run and marks the Film; it is no window row, so the set stays complete');
 }
 w=base();w.show(null,NOW-90*H,NOW-89*H,{tmdb:'999'});out=await w.close().read();
 assert.equal(out.status,'ok','an unattached row outside the window that names no shown Film says nothing about the programme');

 // The alias and ancestor caps of the by-film read, at the cap and past it. The Film answers like the by-film read; the set is a different question. Past the ancestor cap window rows are refused, so the set is incomplete.
 // An alias overflow withholds no window row: the by-film read is `partial` there and the set is still complete, as it is for an unattached row outside the window
 const same=async(world,id)=>{const strict=(await readAvailabilityByFilm({DB:d1Standin(world.file)},[id],{nowMs:NOW})).films[0],got=film(out,id);assert.deepEqual([got.reasons,got.availability.state],[strict.reasons,strict.availability.state],id);return [out.status,out.reasons,got.availability.state];};
 for(const [count,want] of [[7,['ok',[],'available']],[11,['ok',[],'available']]]){
  w=base();for(let i=0;i<count;i++)w.film('film:a',[lid('X'+i)]);out=await w.close().read();assert.deepEqual(await same(w,'film:a'),want,count+1+' aliases');
 }
 for(const [count,want] of [[15,['ok',[],'soon']],[16,['partial',['identity_fanout'],'unavailable']],[20,['partial',['identity_fanout'],'unavailable']]]){
  w=base();for(let i=0;i<count;i++){w.film('film:m'+i);w.redirect('film:m'+i,'film:b');}out=await w.close().read();assert.deepEqual(await same(w,'film:b'),want,count+' ancestors');
 }
 for(const [count,want] of [[8,['ok',[],'soon']],[9,['partial',['identity_fanout'],'unavailable']]]){
  w=base();let to='film:b';for(let i=0;i<count;i++){w.film('film:d'+i);w.redirect('film:d'+i,to);to='film:d'+i;}out=await w.close().read();assert.deepEqual(await same(w,'film:b'),want,count+' hops above');
 }

 w=base();w.show('film:a',NOW-9*H,NOW-7*H,{tmdb:'202'});out=await w.close().read(); // stored on a, names a movie of b
 assert.deepEqual([out.status,out.reasons,statesOf(out.films),film(out,'film:a').reasons],['partial',['stale_binding'],known,['stale_binding']]);

 w=base();w.film('film:rival',[tmdb('303',0,0)]);w.film('film:c',[tmdb('303')]);w.show('film:c',NOW-3*H,NOW-H,{tmdb:'303'});out=await w.close().read();
 assert.deepEqual([out.status,out.reasons,statesOf(out.films)],['partial',['stale_binding'],known],'a refused Film is not in the programme');
 assert.deepEqual(out.incompleteFilms,[{filmId:'film:c',reasons:['stale_binding','competing_owner']}]);

 w=base();w.evidence('film:a','AAA1','101','refutes');out=await w.close().read();
 assert.deepEqual([out.status,statesOf(out.films),out.incompleteFilms.length],['partial',{'film:b':'soon'},1],'the pair veto of the resolver decides');

 w=base();w.show(null,NOW-90*H,NOW-89*H);out=await w.close().read(); // no reference at all, anywhere in the run
 assert.deepEqual([out.status,out.reasons,statesOf(out.films),out.films.every(item=>item.partial)],['partial',['reference_less_run'],known,true]);

 // a chain past the hop cap is refused, and the survivor it reaches is incomplete
 w=base();let from='film:h0';w.film(from);for(let i=1;i<9;i++){w.film('film:h'+i);w.redirect(from,'film:h'+i);from='film:h'+i;}w.redirect(from,'film:b');w.show('film:h0',NOW-3*H,NOW-H,{tmdb:'202'});out=await w.close().read();
 assert.deepEqual([out.status,statesOf(out.films),film(out,'film:b').reasons,out.incompleteFilms],['partial',{'film:a':'available'},['identity_fanout','stale_binding'],[{filmId:'film:h0',reasons:['stale_binding','identity_fanout']}]]);
}

// ---- 3. Unavailable: never a cut or an empty list ----
{
 const w=world();
 w.film('film:a',[tmdb('101')]);for(let i=0;i<3;i++)w.show('film:a',NOW-(i+3)*H,NOW-(i+2)*H,{tmdb:'101'});
 w.close();
 const refused=async(options,edit=null)=>{let file=w.file;if(edit){file=path.join(root,'e-'+(worlds++)+'.sqlite');fs.copyFileSync(w.file,file);exec(file,edit);}const out=await readAvailabilityWindow({DB:counted(file).DB},{nowMs:NOW,...options});return [out.status,out.http,out.reason,out.films.length];};
 assert.equal((await w.read({rowMax:3})).status,'ok','exactly the cap is whole');
 assert.deepEqual(await refused({rowMax:2}),['unavailable',503,'window_truncated',0]);
 assert.deepEqual(await refused({budgetLimit:AVAILABILITY_WINDOW_STATEMENTS-1}),['unavailable',503,'budget_exceeded',0]);
 assert.deepEqual(await refused({},"UPDATE published_epg_authority SET mode='r2';"),['unavailable',503,'published_marker_invalid',0]);
 assert.deepEqual(await refused({},'UPDATE published_epg_authority SET programme_run_id=NULL;'),['unavailable',503,'published_marker_invalid',0]);
 assert.deepEqual(await refused({},"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;"),['unavailable',503,'film_person_held',0]);
 assert.deepEqual(await refused({},'DROP TABLE film_redirect;'),['unavailable',503,'canonical_read_unavailable',0]);
 const heldLate=await readAvailabilityWindow({DB:counted(w.file,{before:index=>{if(index===2)exec(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");}}).DB},{nowMs:NOW});
 assert.deepEqual([heldLate.status,heldLate.reason,heldLate.films],['unavailable','film_person_held',[]],'a marker held between the gate and the batch refuses the whole read');
 assert.deepEqual((await readAvailabilityWindow({},{nowMs:NOW})).reason,'canonical_read_unavailable');
 assert.deepEqual([(await readAvailabilityWindow({DB:counted(w.file).DB},{})).status],['invalid']);
}

// ---- 4. One snapshot: every row of the answer comes from one batch, so a writer at any point gives the answer before or after it, never a mix ----
{
 const w=world();
 w.film('film:a',[tmdb('101')]);w.film('film:b',[tmdb('202')]);w.film('film:old');w.redirect('film:old','film:a');
 w.show('film:old',NOW-3*H,NOW-H,{tmdb:'101'});w.show('film:b',NOW-3*H,NOW-H,{tmdb:'202'});
 w.close();
 // One transaction moves the claim of film:a, the merge target of film:old, its row and the run marker together. A mix of the two states would refuse a row (`partial`) or show another set.
 const move="BEGIN;UPDATE film_external_id SET film_id='film:b' WHERE film_id='film:a';UPDATE film_redirect SET to_film_id='film:b' WHERE from_id='film:old';UPDATE published_epg_show SET canonical_film_id='film:b',start_ms=start_ms+1 WHERE source_tmdb='101';UPDATE published_epg_authority SET generation=6;COMMIT;";
 const before={'film:a':'available','film:b':'available'},after={'film:b':'available'},seen=[];
 let trips=1;
 for(let at=0;at<=trips;at++){
  const file=path.join(root,'t-'+at+'.sqlite');fs.copyFileSync(w.file,file);
  const db=counted(file,{before:index=>{if(index===at)exec(file,move);}}),out=await readAvailabilityWindow({DB:db.DB},{nowMs:NOW});
  trips=db.trips.length;
  assert.equal(out.status,'ok','writer before trip '+at+': '+JSON.stringify([out.reason,out.reasons]));
  assert.deepEqual([out.marker.generation,statesOf(out.films)],out.marker.generation===5?[5,before]:[6,after],'writer before trip '+at);
  seen.push(out.marker.generation);
  assert.deepEqual(db.trips.map(trip=>trip.length),[1,1,AVAILABILITY_WINDOW_STATEMENTS-2],'the shared gate, then one batch');
  assert.ok(db.trips.slice(0,2).flat().every(({sql})=>!/published_epg|film_external_id|film_redirect|film_identity_evidence/.test(sql)),'nothing of the answer is read outside the batch');
  assert.ok(db.trips.flat().every(({sql})=>/^SELECT /.test(sql)&&!/\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(sql)),'the window reads only');
 }
 assert.deepEqual(seen,[6,6,6,5]);
}

// ---- 5. Differential: random identity worlds, against readAvailabilityByFilm for every Film a row could mean ----
{
 let seed=20261222;const rnd=n=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return Math.floor(seed/4294967296*n);},pick=list=>list[rnd(list.length)];
 const verdicts=new Set(),hops=new Set(),perFilm=new Set(),filmOnly=new Set(),shared=reason=>['alias_overflow','identity_fanout','unbound_rows'].includes(reason);let positives=0;
 for(let round=0;round<3;round++){
  const w=world(),ids=[];
  for(let c=0;c<100;c++){
   const films=Array.from({length:3+rnd(4)},(_,i)=>`film:z${c}_${i}`),T=i=>String(1000+c*20+i),L=i=>`Z${c}x${i}`,values=[];
   for(const id of films)w.film(id,[],{runtime:rnd(3)?100:null});
   for(let i=0;i<films.length;i++){
    for(const [scheme,value,odds] of [['tmdb',T(i),85],['letterboxd',L(i),55],['tmdb_tv',T(i),10],['letterboxd_slug',L(i),20]])if(rnd(100)<odds){
     const id=pick(films);w.film(id,[[scheme,value]]);if(scheme==='tmdb'||scheme==='letterboxd')values.push([id,scheme,value]);
     if(!rnd(9))w.film(pick(films),[[scheme,value,0,rnd(2)]]);
    }
   }
   for(let i=pick([0,0,1,1,2,3,5]);i>0;i--){const from=pick(films),to=pick(films);if(from!==to)w.redirect(from,to);}
   if(c%15===1){let from=films[0];for(let i=0;i<9;i++){const to=`film:z${c}_h${i}`;w.film(to);w.redirect(from,to);from=to;ids.push(to);}} // around the hop cap
   if(c%15===2)for(let i=0;i<10;i++){w.film(films[0],[lid(L(50+i))]);values.push([films[0],'letterboxd',L(50+i)]);} // more aliases than the resolver keeps
   if(c%15===3)for(let i=0;i<66;i++)w.film(films[0],[['letterboxd_slug',L(50+i)]]); // more claims than one Film may have
   if(c%15===4){w.film(films[0],[['letterboxd_slug',L(49)]]);for(let i=0;i<18;i++)w.film(`film:z${c}_f${i}`,[['letterboxd_slug',L(49),0,0]]);} // more competing Films than the cap
   if(c%15===5){w.film(films[0],[['letterboxd_slug',L(49)]]);w.film(`film:z${c}_g`,[['letterboxd_slug',L(49),0,0],...Array.from({length:65},(_,i)=>['letterboxd_slug',L(50+i)])]);w.show(films[0],NOW-3*H,NOW-H,{tmdb:T(0)});} // a competing Film with more claims than the cap
   if(c%15===6||c%15===7){const n=c%15===6?20:3;for(let i=0;i<n;i++){w.film(`film:z${c}_a${i}`);w.redirect(`film:z${c}_a${i}`,films[0]);}w.film(films[0],[lid(L(60))]);w.show(`film:z${c}_a0`,NOW-3*H,NOW-H,{lid:L(60)});} // more ancestors than the cap, and fewer
   if(!rnd(8))w.retire(films[0],T(rnd(films.length)));
   for(const id of films)for(const l of values)for(const t of values)if(l[0]===id&&t[0]===id&&l[1]==='letterboxd'&&t[1]==='tmdb')for(let i=rnd(3);i>0;i--)w.evidence(id,l[2],t[2],pick(['asserts','asserts','asserts','restricts','refutes']));
   for(let i=2+rnd(6);i>0;i--){
    const [id,scheme,value]=values.length&&rnd(10)?pick(values):[pick(films),'tmdb',T(15)],start=NOW+(rnd(100*60)-74*60)*60000;
    const other=values.find(item=>item[0]===id&&item[1]!==scheme),refs={[scheme==='tmdb'?'tmdb':'lid']:value};
    if(other&&rnd(2))refs[scheme==='tmdb'?'lid':'tmdb']=other[2];
    w.show(rnd(7)?id:rnd(2)?pick(films):null,start,rnd(3)?start+100*60000:pick([null,start-5]),refs);
   }
   ids.push(...films);
  }
  w.close();
  const out=await w.read();
  assert.equal(out.status,'partial','round '+round+' '+out.reason);
  for(const item of out.incompleteFilms)verdicts.add(item.reasons[1]);
  for(const film of out.films)for(const id of film.storedFilmIds)hops.add(id===film.filmId?0:w.sql.some(text=>text.includes('film_redirect')&&text.includes("('"+id+"','"+film.filmId+"'"))?1:2);
  const want={},caps=new Map();
  for(let at=0;at<ids.length;at+=40){
   const read=await readAvailabilityByFilm({DB:d1Standin(w.file)},ids.slice(at,at+40),{nowMs:NOW,budgetLimit:100000,perFilmMax:5000,requestMax:5000});
   assert.equal(read.http,200,read.reason);
   for(const film of read.films)if(film.survivorFilmId===film.filmId)caps.set(film.filmId,film.reasons.filter(shared));
   for(const film of read.films)if(film.survivorFilmId===film.filmId&&film.availability.state!=='unavailable')want[film.filmId]=film.availability;
  }
  const got=Object.fromEntries(out.films.filter(film=>film.availability.state!=='unavailable').map(film=>[film.filmId,film.availability]));
  assert.deepEqual(Object.keys(got).sort(),Object.keys(want).sort(),'round '+round+': the same Films');
  for(const [id,availability] of Object.entries(want))assert.deepEqual([got[id].state,got[id].appearsAt,got[id].archiveUntil],[availability.state,availability.appearsAt,availability.archiveUntil],'round '+round+' '+id);
  for(const film of out.films){assert.deepEqual(film.reasons.filter(shared).sort(),[...caps.get(film.filmId)].sort(),'round '+round+' reasons of '+film.filmId);film.reasons.forEach(reason=>perFilm.add(reason));}
  // The known differences: these per-Film reasons of the by-film read withhold no window row. They are recorded here and are not part of the state of the set.
  for(const film of out.films)for(const reason of film.reasons)if(!out.reasons.includes(reason))filmOnly.add(reason);
  assert.ok(out.reasons.every(reason=>['replay_not_complete','reference_less_run','unbound_rows','stale_binding','identity_fanout'].includes(reason)),'round '+round+' '+out.reasons);
  positives+=Object.keys(want).length;
 }
 assert.ok(positives>150,'too few Films in the programme: '+positives);
 for(const reason of ['competing_owner','unsettled_claim','redirect_cycle','identity_fanout'])assert.ok(verdicts.has(reason),reason+' was not generated: '+[...verdicts]);
 for(const reason of ['alias_overflow','identity_fanout','unbound_rows'])assert.ok(perFilm.has(reason),reason+' was not generated');
 assert.deepEqual([...filmOnly],['alias_overflow'],'reasons of a Film that are not reasons of the set');
 assert.deepEqual([...hops].sort(),[0,1,2],'direct, one-hop and longer redirects');
}

// ---- 6. The recorded production size (22 December 2026: 14,158 window rows, 6,453 Films) inside the D1 limits ----
{
 const FILMS=6453,ROWS=14158,w=world();
 const series=(name,count)=>'WITH RECURSIVE '+name+'(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM '+name+' WHERE i+1<'+count+') ';
 const into=(table,columns,select,count=FILMS)=>w.sql.push('INSERT INTO '+table+' ('+columns+') '+series('n',count)+'SELECT '+select+' FROM n'),more=text=>{w.sql[w.sql.length-1]+=(text||'')+';';};
 into('film','id,contract_version,updated_at',"'film:p'||i,1,'"+AT+"'");more();
 into('canonical_revision','kind,id,revision,updated_at',"'film','film:p'||i,1,'"+AT+"'");more();
 into('film_metadata','film_id,schema_version,runtime,genres_json,payload_json,updated_at',"'film:p'||i,1,100,'[]','{}','"+AT+"'");more();
 into('film_external_id','film_id,scheme,value,trusted,conflicting',"'film:p'||i,'tmdb',CAST(1000+i AS TEXT),1,0");more();
 for(const scheme of ['letterboxd','letterboxd_slug']){into('film_external_id','film_id,scheme,value,trusted,conflicting',"'film:p'||i,'"+scheme+"','P'||i,1,0");more(' WHERE i%4=0');}
 // Every third Film is in the archive, every third airs now, every third starts tomorrow; its later rows repeat the same phase.
 into('published_epg_show','programme_run_id,film_id,channel_id,start_ms,end_ms,basis,source_lid,source_tmdb,canonical_film_id',"'"+RUN+"','tmdb_'||(1000+i%"+FILMS+"),'c'||i,"+NOW+"+CASE i%"+FILMS+"%3 WHEN 0 THEN -7200000 WHEN 1 THEN -600000 ELSE 3600000 END,"+NOW+"+CASE i%"+FILMS+"%3 WHEN 0 THEN -60000 ELSE 7200000 END,'discovery',CASE WHEN i%"+FILMS+"%4=0 THEN 'P'||(i%"+FILMS+") END,CAST(1000+i%"+FILMS+" AS TEXT),'film:p'||(i%"+FILMS+")",ROWS);more();
 w.close();
 const db=counted(w.file),out=await readAvailabilityWindow({DB:db.DB},{nowMs:NOW});
 assert.deepEqual([out.status,out.reason,out.films.length],['ok',undefined,FILMS]);
 assert.deepEqual(out.films.reduce((sum,film)=>{sum[film.availability.state]=(sum[film.availability.state]||0)+1;return sum;},{}),{available:FILMS/3,soon:FILMS*2/3});
 assert.deepEqual([out.statements,db.trips.length,db.trips.flat().length],[9,3,9],'statements and round trips do not grow with the window');
 assert.ok(db.trips.flat().every(({params})=>params.length<=5&&params.every(value=>typeof value==='number'||value==null)),'two instants and the row cap (once per kind of row) are the only binds: no id list is ever bound');
 assert.ok(ROWS*2<AVAILABILITY_WINDOW_ROW_MAX,'the row cap keeps room above the recorded window');
}
console.log('availability-window: all sections passed');
