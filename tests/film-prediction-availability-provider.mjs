// AIR-854 (X3): the dormant by-film Hot and start relations (src/film-prediction-availability-provider.js) against the LIVE legacy rules, on the full migration chain with the D1 limits that matter to one large statement.
// The oracle is the running Worker code, not a copy: `readCompletedProgramme` and recorded copies of the retired priority rules and queue orders get the same synthetic shows. Nothing here calls Cloudflare, R2, TMDB or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {flowWorld,migrated,sql} from './prediction-d1-flow-lib.mjs';
import {planOf,vmSteps} from './film-discovery-order-reader-lib.mjs';
import * as A from '../src/film-prediction-availability-provider.js';
import * as PublishedEpg from '../src/published-epg.js';
import {createSelectionPlanner} from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';
import {readModelInputs,assertCommittable,assertBatchInput} from '../src/prediction-model-input.js';

const H=3600000,D=24*H,NOW=Date.parse('2026-12-10T18:30:00.000Z'),AT='2026-12-01T00:00:00.000Z';
const iso=ms=>new Date(ms).toISOString(),q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const LIMITS={maxBinds:100,compoundSelect:5,exprDepth:100};
const dbOf=(file,options={})=>d1Standin(file,{...LIMITS,...options});
const film=n=>'film:'+n,lid=n=>'L'+n;

// ---- the synthetic publication -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const exec=(file,out)=>{for(let i=0;i<out.length;i+=2000)sql(file,'BEGIN;\n'+out.slice(i,i+2000).join(';\n')+';\nCOMMIT');};
const generation=(run,published,{replayed=null}={})=>`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES (${q(run)},'published',${q(published)},'${'a'.repeat(64)}',${q(published)},${q(replayed)})`;
const pin=(run,{certified=true,mode='d1',cutover='open'}={})=>`UPDATE published_epg_authority SET mode='${mode}',cutover='${cutover}',programme_run_id=${q(run)},generation=generation+1,finalized_run_id=${certified?q(run):'NULL'},finalized_at=${certified?q(AT):'NULL'} WHERE id=1`;
const filmRow=(n,{discovered=null,claims=true}={})=>[`INSERT INTO film (id,contract_version,original_title,updated_at,discovered_at_ms,discovery_source,discovery_proof_digest) VALUES ('${film(n)}',1,'T${n}','${AT}',${discovered??'NULL'},${discovered?"'historical'":'NULL'},${discovered?"'"+'c'.repeat(64)+"'":'NULL'})`,
 ...(claims?[`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${film(n)}','tmdb','${n}',1,0),('${film(n)}','letterboxd','${lid(n)}',1,0)`]:[])];
const redirect=(from,to)=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${from}','${to}','${AT}')`;
let slot=0;
const show=(run,start,{canon,tmdb=null,lid:source=null,key=null,channel='c'+(slot++),basis='discovery'})=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,channel,basis,source_lid,source_tmdb,canonical_film_id) VALUES (${q(run)},${q(key??(source??'tmdb_'+tmdb))},${q(channel)},${start},'C',${q(basis)},${q(source)},${q(tmdb)},${q(canon)})`;
const rowsOf=(file,relation)=>new Map(sql(file,`SELECT * FROM (${relation.sql})`).map(({film_id,...facts})=>[film_id,facts]));
const count=(file,relation)=>sql(file,`SELECT COUNT(*) AS n, COUNT(DISTINCT film_id) AS d FROM (${relation.sql})`)[0];
// Both forms of both relations say the same, one row per Film.
function relations(file,providers){
 const out={};
 for(const [name,spec] of Object.entries(providers)){
  const walk=count(file,spec),keyed=count(file,spec.keyed);
  assert.equal(walk.n,walk.d,name+': one row per Film in the walk');assert.equal(keyed.n,keyed.d,name+': one row per Film in the lookup');
  out[name]=rowsOf(file,spec);
  assert.deepEqual([...out[name]].sort(),[...rowsOf(file,spec.keyed)].sort(),name+': the walk and the lookup are one relation');
 }
 return out;
}
const legacy=await flowWorld({films:1});
// ADR 0319: the planner adds one rank to the live rules, for a deadline closer than three hours.
const ranked=p=>p.rank===0&&p.expiresInMs<3*H?2:p.rank;
// The priority rules of the retired legacy queue (`predictionPriority`, removed by AIR-892), kept here as the reference the relations were accepted against.
function liveRules(film,now=Date.now()){
 const starts=(film.shows||[]).map(s=>s.start).filter(t=>Number.isFinite(t)&&t>=now-72*3600000&&t<now+24*3600000);
 if(!starts.length&&Number.isFinite(film.epgLastAiring)&&legacy.ctx.filmIsHot(film,now))starts.push(film.epgLastAiring);
 const hot=legacy.ctx.filmIsHot(film,now),availableNow=starts.some(t=>t<=now),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid'}).format(now),availableToday=starts.some(t=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid'}).format(t)===today),deadline=starts.length?Math.max(...starts)+72*3600000:null;
 return {hot,availableNow,availableToday,availableUntil:deadline?new Date(deadline).toISOString():null,rank:hot?(availableNow&&deadline-now<=24*3600000?0:1):2,expiresInMs:deadline?deadline-now:Infinity};
}
// The showings of the completed programme by TMDB id, as the retired queue read them (`completedShowsByTmdb`, removed by AIR-892).
function showsByTmdbId(programme){
 const out=new Map();
 for(const entry of [...(programme?.films||[]),...(programme?.catalogFilms||[])]){
  if(entry?.tmdbId==null||!Array.isArray(entry.shows))continue;
  const key=String(entry.tmdbId);out.set(key,[...(out.get(key)||[]),...entry.shows]);
 }
 return out;
}
// What the live rules say about one show list, in the columns of the relations. A Film is left out of the start relation only when its earliest start itself makes it Hot.
function wanted(starts,now){
 const p=liveRules({shows:starts.map(start=>({start}))},now),earliest=starts.length?Math.min(...starts):null;
 return p.hot?{hot:{rank:ranked(p),expires_in_ms:p.expiresInMs,available:p.availableNow||p.availableToday?1:0,earliest_start_ms:earliest},start:legacy.ctx.filmIsHot({shows:[{start:earliest}]},now)?null:earliest}:{hot:null,start:earliest};
}
// `specs`: Film number -> the starts that count. Everything the database holds beyond them must not show.
function equalToLegacy(file,providers,specs,now,label){
 const got=relations(file,providers);
 for(const [n,starts] of specs){
  const want=wanted(starts,now);
  assert.deepEqual(got.hot.get(film(n))??null,want.hot,label+': Hot facts of '+film(n)+' '+JSON.stringify(starts.map(s=>s-now)));
  if(providers.start)assert.equal(got.start.get(film(n))?.earliest_start_ms??null,want.start,label+': start of '+film(n));
 }
 for(const relation of Object.values(got))for(const id of relation.keys())assert.ok(specs.has(Number(id.slice(5))),label+': no other Film appears: '+id);
 return got;
}

// ---- 1. Facts and edges to the millisecond, at ordinary, midnight and clock-change instants -----------------------------------------------------------------------------------------------------------------
for(const now of [NOW,Date.parse('2026-12-10T22:59:59.999Z'),Date.parse('2026-12-10T23:00:00.000Z'),Date.parse('2026-10-25T00:30:00.000Z'),Date.parse('2026-10-24T23:10:00.000Z'),Date.parse('2027-03-27T23:30:00.000Z'),Date.parse('2027-03-28T10:00:00.000Z')]){
 const file=migrated(),day=A.priorityClock(now),out=[generation('r',iso(now-H)),generation('other',iso(now-D)),pin('r')],specs=new Map();
 const midnight=[-1,0,1,2].map(k=>{const at=new Date(now+k*D);let t=Date.UTC(at.getUTCFullYear(),at.getUTCMonth(),at.getUTCDate(),0);return [t-H,t-2*H];}).flat();
 const edges=[now-72*H,now-69*H,now+24*H,now-48*H,now,...midnight].flatMap(at=>[at-1,at,at+1]);
 let n=1000;
 for(const at of edges)specs.set(++n,[at]);                                                          // one show exactly at each edge
 for(const at of edges)specs.set(++n,[at,now-100*H]);                                                // the same beside a start before the window: the earliest start is not a window fact
 for(const [a,b] of [[now-60*H,now-49*H],[now-60*H,now+H],[now-H,now+30*H],[now+23*H,now+40*H],[now+50*H,now+30*H],[now-90*H,now-100*H]])specs.set(++n,[a,b,b]); // repeats and equal starts on two channels
 specs.set(++n,[]);
 for(const [m,starts] of specs){out.push(...filmRow(m));for(const at of starts)out.push(show('r',at,{canon:film(m),tmdb:String(m)}));out.push(show('other',now-H,{canon:film(m),tmdb:String(m)}));}
 exec(file,out);
 const got=equalToLegacy(file,A.availabilityProviders({programmeRunId:'r',nowMs:now}),specs,now,iso(now));
 // at local midnight the day is the rest of the window, so nothing Hot is "later than today"
 assert.deepEqual([...new Set([...got.hot.values()].map(f=>f.rank+'/'+f.available))].sort(),day.availableBeforeMs===day.toMs?['0/1','1/1','2/1']:['0/1','1/0','1/1','2/1'],iso(now)+': Last Chance, available, and later than today');
 assert.ok(day.availableBeforeMs<=now+D&&day.availableBeforeMs>now);
}

// ---- 2. Identity: survivors, stale references, unbound rows ---------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=migrated(),out=[generation('r',iso(NOW-H)),pin('r')],specs=new Map();
 const add=(n,starts)=>{specs.set(n,starts);out.push(...filmRow(n));};
 const bound=(n,at,over={})=>out.push(show('r',at,{canon:film(n),tmdb:String(n),...over}));
 const loser=(id,to)=>out.push(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${AT}')`,redirect(id,to));
 add(1,[NOW-5*H,NOW-3*H,NOW-H,NOW-H]);loser('film:1a',film(1));loser('film:1b','film:1a');               // own rows, one hop and two hops, with an equal start on two of them
 bound(1,NOW-3*H);bound(1,NOW-H);bound(1,NOW-5*H,{canon:'film:1b'});bound(1,NOW-H,{canon:'film:1a'});
 add(2,[NOW+30*H]);loser('film:2a',film(2));bound(2,NOW+30*H,{canon:'film:2a'});                           // only a loser's row, not Hot
 add(3,[NOW-H]);bound(3,NOW-9*H,{tmdb:'999999'});bound(3,NOW-8*H,{lid:'L-gone'});bound(3,NOW-H,{lid:lid(3)});   // a stale reference (either one) never hides or helps the later valid row
 add(11,[NOW+40*H]);bound(11,NOW+30*H,{tmdb:'999999'});bound(11,NOW+40*H);                                 // the same for a Film that is not Hot
 add(4,[]);bound(4,NOW-H,{canon:null});                                                                     // unbound
 add(5,[]);out.push(`UPDATE film_external_id SET trusted=0 WHERE film_id='${film(5)}' AND scheme='tmdb'`);bound(5,NOW-H);     // the claim is no longer trusted
 add(6,[]);out.push(`UPDATE film_external_id SET conflicting=1 WHERE film_id='${film(6)}' AND scheme='letterboxd'`);bound(6,NOW-H,{lid:lid(6)});
 add(7,[]);add(8,[]);out.push(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${film(8)}','tmdb','7',0,0)`);bound(7,NOW-H);   // a second holder of the value
 add(9,[]);bound(9,NOW-H,{tmdb:'10'});add(10,[NOW-H]);bound(10,NOW-H);                                      // the row of one Film names the claim of another: it counts for neither, not even for the claim's holder
 loser('film:x1','film:1');out.push("DELETE FROM film_redirect WHERE from_id='film:x1'","INSERT INTO film (id,contract_version,updated_at) VALUES ('film:x2',1,'"+AT+"')",redirect('film:x1','film:x2'),redirect('film:x2','film:x1'));
 out.push(show('r',NOW-H,{canon:'film:x1',tmdb:'1'}));                                                      // a redirect cycle has no survivor
 for(const [n,hops] of [[20,8],[30,9]]){add(n,hops===8?[NOW-H]:[]);let to=film(n);for(let k=1;k<=hops;k++){loser(`film:${n}h${k}`,to);to=`film:${n}h${k}`;}bound(n,NOW-H,{canon:to});}   // the resolver's hop bound: eight, not nine
 add(40,[NOW+40*H]);bound(40,NOW+40*H,{tmdb:null,key:'x40'});                                              // attached and reference-less: nothing to contradict, reported by the coverage (as the by-film reader does)
 exec(file,out);
 const providers=A.availabilityProviders({programmeRunId:'r',nowMs:NOW});
 equalToLegacy(file,providers,specs,NOW,'identity');
 const audit=sql(file,A.availabilityAuditSql({programmeRunId:'r'}))[0];
 assert.deepEqual(audit,{total:20,unbound:1,reference_less:1,stale:9},'every row is classified once');
 const state=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW,audit:true});
 assert.deepEqual([state.status,state.coverage,state.reasons],['ok','incomplete',['unbound_rows','reference_less_run','discovery_replay_pending','stale_binding']]);
 assert.deepEqual(state.counts,audit);
}

// ---- 3. The order of the planner equals the order of the live queue ----------------------------------------------------------------------------------------------------------------------------------------
const context=now=>({now,profileHash:'a'.repeat(64),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1});
const admission={sql:`SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, 1 AS eligible, 1 AS model_input_ready, NULL AS input_available_ms FROM film WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=film.id)`};
const plannerOf=(db,providers,options={})=>createSelectionPlanner(db,{providers:{admission,...providers},verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}])),...options});
const ordered=async(file,providers,now,size,options)=>{const out=await plannerOf(dbOf(file),providers||{},options).select({size,context:context(now)});assert.equal(out.outcome,'filled',out.reasons.join('|'));return out.ids;};
const legacyId=id=>'film:'+id.slice(5);
const FILMS=90,specOf=(n,now)=>{
 const pick=k=>(n*2654435761>>>k)%97,starts=[];
 // whole hours on purpose: many Films share a start, a deadline and an availability class, so every tie-break of the order decides something
 for(let k=0;k<n%4;k++)starts.push(now-110*H+((pick(k*5)*7+k*13)%180)*H);
 return starts;
};
const discoveredOf=n=>NOW-40*D-(n%7)*D;
// ---- 1b. ADR 0319: under three hours left goes behind every other Hot Film, and stays in front of the rest ------------------------------------------------------------------------------------------------
{
 const file=migrated(),out=[generation('r',iso(NOW-H)),pin('r')];
 // Film: 1 = 2h59m left, 2 = 10 minutes left, 3 = exactly 3h left, 4 = 10h left, 5 = shows tomorrow (rank 1), 6 = not Hot
 const starts=new Map([[1,NOW-69*H-60000],[2,NOW-72*H+600000],[3,NOW-69*H],[4,NOW-62*H],[5,NOW+20*H],[6,NOW+50*H]]);
 for(const [n,at] of starts)out.push(...filmRow(n),show('r',at,{canon:film(n),tmdb:String(n)}));
 exec(file,out);
 const providers=A.availabilityProviders({programmeRunId:'r',nowMs:NOW}),hot=rowsOf(file,providers.hot);
 assert.deepEqual([1,2,3,4,5].map(n=>hot.get(film(n)).rank),[2,2,0,0,1]);
 assert.deepEqual(await ordered(file,providers,NOW,6),[3,4,5,2,1,6].map(film),'watchable first, then the ending ones, then the rest');
}

// a third of the Films air under a merged id
const queueWorld=async now=>{
 const specs=new Map();for(let n=1;n<=FILMS;n++)specs.set(1000+n,specOf(n,now));
 const w=await flowWorld({films:FILMS,extra:n=>({id:'tmdb_'+(1000+n),tmdbId:String(1000+n),canonicalIdentity:'tmdb:'+(1000+n),discoveredAt:iso(discoveredOf(n)),shows:specs.get(1000+n).map((start,k)=>({start,channelId:'c'+k}))})});
 return {w,specs};
};
const store=(run,specs)=>{
 const out=[];
 for(const [n,starts] of specs){
  out.push(...filmRow(n,{discovered:discoveredOf(n-1000)}));
  if(n%3===0)out.push(`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:m${n}',1,'${AT}')`,redirect('film:m'+n,film(n)));
  starts.forEach((at,k)=>out.push(show(run,at,{canon:n%3===0&&k%2===0?'film:m'+n:film(n),tmdb:String(n),lid:k===1?lid(n):null})));
 }
 return out;
};
{
 const {w,specs}=await queueWorld(NOW),file=migrated();
 // The orders the retired live queue builder produced for this publication (NOW, then four carried instants), recorded before AIR-892 removed it.
 const recorded=JSON.parse(fs.readFileSync(new URL('./fixtures/film-prediction-availability-legacy.json',import.meta.url),'utf8')),queue=recorded.queue;
 assert.equal(queue.priorityBasis,'completed');
 exec(file,[generation('r',iso(NOW-H),{replayed:iso(NOW-H/2)}),pin('r'),...store('r',specs)]);
 const state=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW});
 assert.deepEqual([state.status,state.basis,state.coverage,state.reasons,state.carryRunId],['ok','completed','known_only',[],null]);
 equalToLegacy(file,state.providers,specs,NOW,'queue world');
 const hot=queue.hotPending.map(legacyId),known=new Set([...specs].filter(([,s])=>s.length).map(([n])=>film(n)));
 assert.ok(hot.length>30&&new Set(hot.map(id=>queue.priority['tmdb_'+id.slice(5)].rank)).size===2,'both Hot ranks are present');
 const ending=id=>ranked(queue.priority['tmdb_'+id.slice(5)])===2,expected=[...hot.filter(id=>!ending(id)),...hot.filter(ending)];
 for(const pageSize of [3,100]){
  const ids=await ordered(file,state.providers,NOW,FILMS,{pageSize});
  assert.deepEqual(ids.slice(0,hot.length),expected,'the Hot order is the live order with the ending Films behind it (page '+pageSize+')');
  // behind Hot the queue sorts a Film with no show FIRST and the accepted planner contract puts it last; the Films with a known start keep one order
  const cold=[...queue.coldPending].map(legacyId).filter(id=>known.has(id));
  assert.ok(cold.length>10,'Films with a known start behind Hot: '+cold.length);
  assert.deepEqual(ids.slice(hot.length).filter(id=>known.has(id)),cold,'the known-start order behind Hot is the live order');
  assert.equal(new Set(ids).size,FILMS,'every Film once');
 }

 // ---- 4. The 36-hour carry of the last completed publication -------------------------------------------------------------------------------------------------------------------------------------------------
 // The queue ranked the completed run at NOW, then a run that is not completed is published. The queue keeps the frozen priority; the relations compute it from the rows of the completed run at the same instant.
 const origin=NOW-H/2;
 exec(file,[`UPDATE published_epg_generation SET published_at=${q(iso(origin))},created_at=${q(iso(origin))} WHERE programme_run_id='r'`,generation('p2',iso(NOW)),pin('p2',{certified:false}),show('p2',NOW,{canon:film(1003),tmdb:'1003'})]);
 for(const [at,[now,want]] of [[NOW+H,'carried'],[NOW+20*H,'carried'],[origin+36*H,'carried'],[origin+36*H+1,'neutral']].entries()){
  const next=recorded.carry[at];
  const carried=await A.readAvailabilityPriority(dbOf(file),{nowMs:now}),label='carry at +'+(now-origin);
  if(want==='neutral'){
   assert.equal(next.hotPending.length,0,label);
   assert.deepEqual([carried.status,carried.reason,carried.providers],['neutral','carry_expired',null],label+': typed, with no relation to misread');
   continue;
  }
  assert.equal(next.priorityBasis,'carried',label);
  assert.deepEqual([carried.status,carried.basis,carried.programmeRunId,carried.evaluatedAtMs,carried.originMs,carried.coverage],['ok','carried','r',NOW,origin,'known_only'],label);
  assert.equal(carried.providers.start,undefined,'the carried priority knows no show');
  const got=relations(file,carried.providers).hot;
  for(const [n] of specs){const p=next.priority['tmdb_'+n],row=got.get(film(n));assert.equal(p.basis,'carried');
   assert.deepEqual(row??null,p.hot?{rank:ranked(p),expires_in_ms:p.expiresInMs,available:p.availableNow||p.availableToday?1:0,earliest_start_ms:null}:null,label+': '+film(n));}
  const live=[...next.hotPending].map(legacyId),ends=id=>ranked(next.priority['tmdb_'+id.slice(5)])===2;
  assert.deepEqual((await ordered(file,carried.providers,now,FILMS)).slice(0,live.length),[...live.filter(id=>!ends(id)),...live.filter(ends)],label+': the carried Hot order is the live one, ending Films behind it');
 }
 // the completed run has no age limit, as today
 exec(file,[pin('p2')]);
 const late=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW+200*H});
 assert.deepEqual([late.basis,late.programmeRunId,late.carryRunId,late.reasons],['completed','p2','r',['discovery_replay_pending']]);
}

// ---- 5. The Finds rows of the last replayed run, until the pinned run is replayed (ADR 0267 decision 5) --------------------------------------------------------------------------------------------------------
{
 const file=migrated(),out=[generation('old',iso(NOW-3*D),{replayed:iso(NOW-3*D)}),generation('a',iso(NOW-D),{replayed:iso(NOW-D)}),generation('b',iso(NOW-H)),pin('b')];
 const members=[];
 for(let n=1;n<=60;n++){
  out.push(...filmRow(n));
  const at=k=>NOW-80*H+((n*37+k*53)%120)*H;
  if(n%5===0){members.push({id:lid(n),title:'T',year:2000,tmdbId:String(n),shows:n%2?[{start:at(9),channelId:'m'+n,basis:'title_year'}]:[]});out.push(`INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('b','programme',${members.length-1},'${lid(n)}')`);
   if(n%2)out.push(show('b',at(9),{canon:film(n),tmdb:String(n),lid:lid(n),basis:'title_year',channel:'m'+n}));
   out.push(show('a',at(10),{canon:film(n),lid:lid(n),basis:'title_year',channel:'sealed'+n}));}                      // a sealed row of the earlier run is never carried
  if(n%4===0)out.push(show('a',at(3),{canon:film(n),tmdb:String(n),basis:'title_year',channel:'u'+n}));                  // nor is one stored under a catalog key
  if(n%4!==0)out.push(show('a',at(1),{canon:film(n),tmdb:String(n),channel:'s'+n%9}),show('a',at(2),{canon:film(n),tmdb:String(n),channel:'t'+n%9}));
  if(n%6===0)out.push(show('b',at(1),{canon:film(n),tmdb:String(n),channel:'s'+n%9}));                                 // replayed already, at the address of the carried row
  if(n%7===0)out.push(show('b',NOW-80*H+(((n+1)*37+53)%120)*H,{canon:film(n),tmdb:String(n),channel:'s'+(n+1)%9}));     // the address of ANOTHER Film's carried row
  out.push(show('old',NOW-2*H,{canon:film(n),tmdb:String(n)}));
 }
 out.push(`INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('b','programme',0,${q(JSON.stringify({runId:'b',films:members}))})`);
 exec(file,out.map(s=>s.replace('INSERT INTO published_epg_show','INSERT OR IGNORE INTO published_epg_show')));
 const programme=await PublishedEpg.readCompletedProgramme({DB:dbOf(file)},'b'),shows=showsByTmdbId(programme);
 const specs=new Map();for(let n=1;n<=60;n++)specs.set(n,[...(shows.get(String(n))||[])].map(s=>Number(s.start)));
 const state=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW});
 assert.deepEqual([state.basis,state.programmeRunId,state.carryRunId,state.reasons],['completed','b','a',['discovery_replay_pending']]);
 const got=equalToLegacy(file,state.providers,specs,NOW,'Finds carry-over'),alone=relations(file,A.availabilityProviders({programmeRunId:'b',nowMs:NOW}));
 assert.ok(got.hot.size>alone.hot.size+10,'the carried rows matter in this fixture');
 const ids=await ordered(file,state.providers,NOW,60);assert.equal(new Set(ids).size,60);
 assert.deepEqual(new Set(ids.slice(0,got.hot.size)),new Set(got.hot.keys()));
 exec(file,["UPDATE published_epg_generation SET discovery_replayed_at='2026-12-10T18:00:00.000Z' WHERE programme_run_id='b'"]);
 const done=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW});
 assert.deepEqual([done.carryRunId,done.coverage,done.reasons],[null,'known_only',[]]);
}

// ---- 6. Unknown is typed, never an empty Hot relation --------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=migrated(),read=(over={},options={})=>A.readAvailabilityPriority(dbOf(file,over),{nowMs:NOW,...options}),none=out=>{assert.equal(out.providers,null);return [out.status,out.reason];};
 exec(file,[generation('r',iso(NOW-H),{replayed:iso(NOW-H)}),...filmRow(1)]);
 exec(file,[pin('r',{mode:'r2',cutover:'held'})]);assert.deepEqual(none(await read()),['unavailable','published_marker_invalid']);
 exec(file,[pin('r',{cutover:'held'})]);assert.deepEqual(none(await read()),['unavailable','published_marker_invalid']);
 exec(file,[pin(null,{certified:false})]);assert.deepEqual(none(await read()),['unavailable','no_published_generation']);
 exec(file,[pin('r',{certified:false})]);assert.deepEqual(none(await read()),['neutral','no_completed_publication'],'an uncompleted run with nothing completed before it');
 exec(file,[pin('r')]);assert.deepEqual([(await read()).status,(await read()).reasons],['ok',['empty_run']],'a completed run with no row is not proof that nothing airs');
 exec(file,[show('r',NOW-H,{canon:null,lid:'L9'})]);assert.deepEqual((await read()).reasons,['unbound_rows']);
 assert.deepEqual(none(await read({onQuery:async()=>{throw new Error('down');}})),['unavailable','canonical_read_unavailable']);
 let moved=false;
 const racing=await read({onQuery:async text=>{if(!moved&&/AS origin/.test(text)){moved=true;exec(file,[pin('r')]);}}});
 assert.deepEqual(none(racing),['unavailable','generation_moved']);
 const one=(await read()).fence;exec(file,[pin('r')]);assert.notEqual((await read()).fence,one,'the fence follows the pin');
 const before=migrated(68);assert.deepEqual(none(await A.readAvailabilityPriority(dbOf(before),{nowMs:NOW})),['unavailable','availability_schema_absent']);
 for(const bad of [{programmeRunId:'',nowMs:NOW},{programmeRunId:'r',nowMs:NaN},{programmeRunId:'r',nowMs:1.5},{programmeRunId:'r',nowMs:NOW,carryRunId:'r'}])assert.throws(()=>A.availabilityProviders(bad),/availability_provider_/);
 const quoted=A.availabilityProviders({programmeRunId:"r' OR '1'='1",nowMs:NOW});assert.equal(rowsOf(file,quoted.hot).size+rowsOf(file,quoted.hot.keyed).size,0,'a run id is a value, never SQL');
}

// ---- 7. An EPG publication changes the order only: the model input and its basis stay ------------------------------------------------------------------------------------------------------------------------
{
 const file=migrated(),input=async()=>{const record=(await readModelInputs({DB:d1Standin(file)},[film(1)])).get(film(1));return {basis:assertCommittable(record),digest:assertBatchInput(record),shape:record.modelMetadata};};
 exec(file,[...filmRow(1),"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
  `INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,content_sha256,updated_at) VALUES ('${film(1)}',1,2000,100,'S',NULL,NULL,'["Drama"]','{}','${'d'.repeat(64)}','${AT}')`,generation('r',iso(NOW-D),{replayed:iso(NOW-D)}),pin('r')]);
 const before=await input();assert.equal(before.basis.genres_state,'present');assert.match(before.digest,/[0-9a-f]{64}/);assert.ok(before.shape,'the input is really read');
 exec(file,[generation('s',iso(NOW-H)),pin('s'),show('s',NOW-H,{canon:film(1),tmdb:'1'}),show('s',NOW-60*H,{canon:film(1),tmdb:'1'})]);
 const state=await A.readAvailabilityPriority(dbOf(file),{nowMs:NOW});assert.equal(state.programmeRunId,'s');assert.equal(rowsOf(file,state.providers.hot).size,1,'the Film became Hot');
 assert.deepEqual(await input(),before,'the model input and its basis did not move');
}

// ---- 8. Access paths without statistics, and an ordered page that does not grow with the run --------------------------------------------------------------------------------------------------------------------
{
 const sized=size=>{
  const file=migrated(),out=[generation('r',iso(NOW-H),{replayed:iso(NOW-H)}),generation('o',iso(NOW-D)),pin('r')];
  for(let n=1;n<=size;n++){out.push(...filmRow(n,{discovered:NOW-n*1000}));for(const run of ['r','o'])out.push(show(run,NOW+25*H+(n*7919%size)*60000,{canon:film(n),tmdb:String(n)}));}
  exec(file,out);return file;
 };
 const small=sized(400),large=sized(1600),providers=A.availabilityProviders({programmeRunId:'r',nowMs:NOW});
 assert.equal(sql(large,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='sqlite_stat1'")[0].n,0,'no statistics, as in production');
 const planner=plannerOf(dbOf(large),providers),texts=Object.entries(planner.planStatements(context(NOW)));
 const concrete=({text,binds})=>{let k=0;return text.replace(/\?/g,()=>q(binds[k++]));};
 const lookup=spec=>`SELECT * FROM (${spec.keyed.sql}) WHERE film_id='film:7'`;
 const plans={hotWalk:planOf(large,providers.hot.sql),startWalk:planOf(large,`SELECT * FROM (${providers.start.sql}) ORDER BY earliest_start_ms LIMIT 100`),hotLookup:planOf(large,lookup(providers.hot)),startLookup:planOf(large,lookup(providers.start)),
  ...Object.fromEntries(texts.map(([name,statement])=>[name,planOf(large,concrete(statement))]))};
 for(const [name,plan] of Object.entries(plans)){
  assert.doesNotMatch(plan,/SCAN (s|e|x|r|z|o|y)\b/,name+': no scan of the shows, the claims, the redirects or the Films of a lookup');
  // AIR-891: a statement over many Films materializes the one pass of the publication and joins it through one automatic index (aliases h and st); nothing else builds an index
  assert.doesNotMatch(plan.replace(/SEARCH (h|st|g) USING AUTOMATIC[^\n]*/g,''),/AUTOMATIC/,name+': no other index built per statement');
 }
 assert.match(plans.startWalk,/published_epg_show_by_generation/);assert.doesNotMatch(plans.startWalk,/TEMP B-TREE/,'the start walk is in index order');
 for(const name of ['hotLookup','startLookup']){assert.match(plans[name],/SEARCH y USING .*INDEX/);assert.match(plans[name],/published_epg_show_by_film \(canonical_film_id=\? AND programme_run_id=\?/);assert.doesNotMatch(plans[name],/by_generation/);}
 assert.match(plans.cold_known_start,/published_epg_show_by_generation/);assert.match(plans.cold_known_start,/TEMP B-TREE FOR (RIGHT PART|LAST \d+ TERMS?) OF ORDER BY/);assert.doesNotMatch(plans.cold_known_start,/^\|  .--USE TEMP B-TREE FOR ORDER BY/m,'only the finished page is sorted whole, never the walk');
 // one walk of the run, as the driver; every join and every uniqueness probe is a lookup
 for(const [name,walks] of [['hot_candidates',1],['watchlist_candidates',1],['all_categories_one_statement',1],['cold_known_start',1],['ready_work_by_category',0]])assert.equal(plans[name].split('published_epg_show_by_generation').length-1,walks,name+': walks of the run');
 const page=concrete(planner.planStatements(context(NOW)).cold_known_start),steps=[small,large].map(file=>vmSteps(file,page));
 assert.ok(steps[1]<steps[0]*1.3,'a page of known starts does not grow with the run: '+steps);
 const point=[small,large].map(file=>vmSteps(file,lookup(providers.start)));assert.ok(point[1]<point[0]*1.3,'nor does a lookup: '+point);
}

// ---- 9. `keyed` is optional: a planner given one form sends the statements it sent before --------------------------------------------------------------------------------------------------------------------
{
 const file=migrated(),plain={hot:{sql:'SELECT id AS film_id,1 AS rank,NULL AS expires_in_ms,1 AS available,NULL AS earliest_start_ms FROM film WHERE id>?',binds:['film:5']},start:{sql:'SELECT id AS film_id,1 AS earliest_start_ms FROM film WHERE id<?',binds:['film:5']}};
 const same=Object.fromEntries(Object.entries(plain).map(([name,spec])=>[name,{...spec,keyed:{...spec}}])),of=providers=>JSON.stringify(plannerOf(dbOf(file),providers).planStatements(context(NOW)));
 assert.equal(of(same),of(plain));
 assert.throws(()=>plannerOf(dbOf(file),{hot:{...plain.hot,keyed:{sql:'DELETE FROM film'}}}),/provider_invalid/);
}

// ---- 10. Reach ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const users=fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js')&&!String(name).endsWith('film-prediction-availability-provider.js')).filter(name=>/film-prediction-availability-provider\.js['"]|availabilityProviders|readAvailabilityPriority/.test(fs.readFileSync(path.join('src',String(name)),'utf8')));
 assert.deepEqual(users,['film-prediction-runtime.js'],'only the runtime assembly uses the relations');
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/film-prediction-availability-provider/,'and build.mjs does not name them (scripts/bundle-scope.mjs scopes them)');
 const text=fs.readFileSync('src/film-prediction-availability-provider.js','utf8');
 assert.doesNotMatch(text,/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\s+(INTO|TABLE|INDEX|OR|FROM|published|film)/,'the module only reads');
}
console.log('film-prediction-availability-provider: ok');
