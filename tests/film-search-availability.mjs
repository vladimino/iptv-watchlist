// AIR-856 (ADR 0248 decision 10, ADR 0243 decision 4): the availability filter and sort of the canonical Film search over the window read of the availability reader, on the full migration chain. The
// capability exists only through the injected `deps.availability`, which the Main and Admin routes pass; the first section proves that a basic request is unchanged by it. Every page sequence is compared with a brute-force answer computed from the
// fixture model (tests/support/film-search-availability-fixture.mjs), not from a reader's SQL. Offline only.
// FILM_SEARCH_AVAILABILITY_FULL=1 runs the same file with the size of a production generation on the local workerd D1 engine and prints the cost of single pages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {STAGE_A_OPEN_SQL,ratedFactSql,watchedFactSql} from './stage-a-consumed.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {CORE_VOLUME,FULL_VOLUME,NOW,HOUR,RUN,GENERATION,buildWorld,writeWorld,answers,availabilityOrder,lit} from './support/film-search-availability-fixture.mjs';
import * as Search from '../src/film-search-reader.js';
import * as Availability from '../src/availability-reader.js';
import {readProgrammeSet} from '../src/person-film-facts.js';

const FULL=process.env.FILM_SEARCH_AVAILABILITY_FULL==='1';
const world=buildWorld(FULL?FULL_VOLUME:CORE_VOLUME),file=writeWorld(world),answer=answers(world);
// Personal facts of some Films, for the watched and rating filters of the basic search (AIR-1035) beside the availability ones.
sql(file,STAGE_A_OPEN_SQL+world.films.filter((_,i)=>i%5===0).slice(0,400).map((film,i)=>i%2?watchedFactSql(film.id):ratedFactSql(film.id,4)).join(''));
const LIMITS={maxBinds:100,compoundSelect:5,exprDepth:100};
const seen=[],standin=target=>d1Standin(target,{...LIMITS,onQuery:text=>{seen.push(text);},onBatch:list=>{seen.push(...list.map(item=>item.text));}});
const engine=FULL?await workerdD1(file):null;
const env={DB:engine?engine.DB:standin(file)};
const copy=change=>{const target=file+'.'+(copy.n=(copy.n||0)+1);fs.copyFileSync(file,target);if(change)sql(target,change);return {file:target,env:{DB:standin(target)}};};
const titles=async ids=>({titles:new Map(ids.map(id=>[id,{value:'Title '+id,tier:'canonical',source:'test'}])),resolverVersion:1});
let clock=NOW;
const deps=(extra={})=>({availability:Availability.openAvailabilityWindow,displayTitles:titles,now:()=>clock,...extra});
const search=(input,extra,on=env)=>Search.filmSearchResponse(on,input,deps(extra));
const text=(a,b)=>a<b?-1:a>b?1:0;
const idsOf=page=>page.body.items.map(item=>item.filmId);

// The one batch of the window read, seen by its head statement.
const windowReads=()=>seen.filter(query=>query.includes('AS replayed')).length;

// Follows `next` to the end. Every page advances, and `workBound` pages may be short or empty but always carry a cursor.
async function drain(input,extra,on=env){
 const items=[],pages=[];
 let cursor=null;
 do{
  const page=await search({...input,...(cursor?{cursor}:{})},extra,on);
  assert.equal(page.http,200,JSON.stringify(page.body.error));
  assert.equal(page.body.unavailable,undefined,JSON.stringify(page.body.unavailable));
  assert.equal(page.body.indexLag,0);
  assert.notEqual(page.body.next??'',cursor,'every request advances');
  assert.ok(page.body.items.length===Number(input.limit??25)||page.body.workBound||!page.body.next,'a short page with a continuation says why');
  assert.ok(!page.body.workBound||page.body.next,'a spent budget always leaves a continuation');
  items.push(...page.body.items);pages.push(page.body);cursor=page.body.next??null;
 }while(cursor);
 return {items,ids:items.map(item=>item.filmId),pages};
}

// ---- 1. Served: a basic request is unchanged ---------------------------------------------------------------------------------------
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const dependency='availability:(searchEnv,options)=>AvailabilityReader.openAvailabilityWindow(searchEnv,options)';
 assert.ok(worker.includes('programme:(searchEnv,options)=>PersonFilmFacts.readProgrammeSet(searchEnv,options),'+dependency+'});'),'the Main route injects the availability domain');
 assert.ok(fs.readFileSync('src/admin/read.js','utf8').includes('{'+dependency+'});'),'and so does the Admin route, on the same contract');
 assert.ok(!fs.readFileSync('src/film-search-reader.js','utf8').includes('availability-reader.js'),'the search reader imports nothing of the availability domain: only an injection connects them');
 assert.deepEqual([Search.FILM_SEARCH_SORTS.availability,Search.FILM_SEARCH_FILTERS.available,Search.FILM_SEARCH_FILTERS.soon],['unavailable','unavailable',undefined]);
 const served=input=>Search.filmSearchResponse(env,input,{displayTitles:titles,now:()=>clock});
 for(const input of [{sort:'availability'},{available:'true'},{available:'nonsense'},{q:'harbor',available:'false',sort:'availability'}]){
  const {http,body}=await served(input);
  assert.equal(http,200);assert.deepEqual(body.items,[]);assert.equal(body.next,undefined);
  assert.deepEqual(body.unavailable,[...(input.sort?[{kind:'sort',facet:'availability',capability:'unavailable'}]:[]),...(input.available?[{kind:'filter',facet:'availability',capability:'unavailable'}]:[])]);
  assert.deepEqual(body.capabilities,{sorts:Search.FILM_SEARCH_SORTS,filters:Search.FILM_SEARCH_FILTERS});
 }
 // A request that uses no availability is the same with the injection: the same statements, cursor and items; only the capability tables name what the injection added.
 for(const input of [{},{q:'harbor'},{q:'harbor',sort:'alphabetical',watchlist:'true'},{genre:'horror',year_min:'1960',direction:'desc',sort:'alphabetical'},{q:'tmdb_100003'},{soon:'nonsense'}]){
  seen.length=0;const plain=await served(input),plainSql=[...seen];
  seen.length=0;
  const injected=input.soon?plain:await search(input);
  if(!input.soon)assert.deepEqual([...seen],plainSql,'no availability statement for '+JSON.stringify(input));
  const neutral=({capabilities:_,...body})=>JSON.stringify(body).replaceAll('"availability":"available"','"availability":"unavailable"');
  assert.equal(neutral(injected.body),neutral(plain.body));
  assert.ok(plain.body.items.length||plain.body.workBound,JSON.stringify(input));
  assert.ok(!JSON.stringify(plain.body.items).includes('coverage'));
 }
 assert.equal((await search({soon:'nonsense'})).body.error.reason,'invalid_soon','an injected parameter is validated');
 assert.equal((await search({q:'tmdb_100003',sort:'availability',available:'true'})).body.items[0].film.filmId,world.films[3].id,'an identity lookup has nothing to filter or order');
}

// ---- 2. The model says what the named cases are meant to be ------------------------------------------------------------------------------
{
 const of=name=>{const {state,coverage,value}=answer.get(world.named[name].id);return [state,coverage,value?.[1]??null];};
 assert.deepEqual(of('manyRows').slice(0,2),['available','known_only'],'the window read has no row cap per Film');
 assert.deepEqual(of('staleArchive'),['soon','incomplete',null],'refusing a stale recording leaves the coming show');
 assert.deepEqual(of('staleOnly'),['unavailable','incomplete',null]);
 assert.deepEqual(of('unbound'),['available','incomplete',null]);
 assert.deepEqual(of('unboundOnly'),['unavailable','incomplete',null]);
 for(const name of ['conflict','refuted','fanout'])assert.deepEqual(of(name),['unavailable','incomplete',null]);
 for(const name of ['windowEdge','startedNoEnd'])assert.deepEqual(of(name),['unavailable','known_only',null]);
 assert.deepEqual(of('dayAhead'),['unavailable','incomplete',null],'no window row, and a partial set proves nothing about such a Film');
 assert.deepEqual(of('lastArchiveMs'),['available','known_only',NOW+1]);
 assert.deepEqual(of('insideDay'),['soon','known_only',NOW+24*HOUR-1+105*60000]);
 assert.deepEqual(of('onAir'),['soon','known_only',NOW+75*60000]);
 assert.deepEqual(of('soonNoEnd'),['soon','known_only',Infinity]);
 assert.deepEqual(of('endByRuntime'),['available','known_only',NOW+62*HOUR]);
 assert.deepEqual(of('twoHop'),['available','known_only',NOW+63*HOUR]);
}

// ---- 3. Parity with the brute-force answer, page by page, on every plan --------------------------------------------------------------------
// The matching set and the basic order come from the basic search (proved by its own test); the availability, the filter and the order come from the model.
const basic=new Map();
async function expected({available,soon,limit:_,...input}){
 const byAvailability=input.sort==='availability',base={...input,...(byAvailability?{sort:'alphabetical'}:{}),limit:50};
 if(byAvailability)delete base.direction;
 const key=JSON.stringify(base);
 if(!basic.has(key))basic.set(key,(await drain(base,{availability:undefined,options:{workBound:5000}})).ids);
 const state=id=>answer.get(id).state;
 const ids=basic.get(key).filter(id=>(available===undefined||(state(id)==='available')===(available==='true'))&&(soon===undefined||(state(id)==='soon')===(soon==='true')));
 return byAvailability?availabilityOrder(answer,ids,input.direction):ids;
}
const shown=item=>item.availability;
const wanted=id=>{const {lifecycle:{state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir},coverage}=answer.get(id);return {state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir,coverage};};
// The sections after the parity follow whole traversals many times over: at full volume they do so over one selective query.
const scope=FULL?{q:'harbor 152'}:{};
let traversals=0,requests=0;
async function parity(input,options){
 const {items,ids,pages}=await drain(input,options?{options}:{}),want=await expected(input),name=JSON.stringify([input,options]);
 assert.equal(new Set(ids).size,ids.length,'one result per Film '+name);
 assert.deepEqual(ids,want,name);
 for(const item of items){
  const {coverage,...rest}=shown(item);
  assert.deepEqual({...rest,coverage:coverage.status},wanted(item.filmId),name+' '+item.filmId);
  assert.equal(coverage.reasons.length>0,coverage.status==='incomplete');
 }
 // Where the candidate list is complete and exact, no traversal ends in an empty page.
 if(pages.length>1&&pages[0].work.plan.startsWith('set:'))assert.ok(pages.at(-1).items.length,'no empty tail '+name);
 traversals++;requests+=pages.length;
 return pages;
}
const plans=new Set(),track=pages=>pages.forEach(page=>plans.add(page.work.plan));
if(FULL){
 track(await parity({sort:'availability',limit:'50'}));
 track(await parity({sort:'availability',direction:'desc',soon:'true',limit:'50'}));
 track(await parity({sort:'availability',available:'true',limit:'50'}));
 track(await parity({sort:'availability',available:'false',q:'harbor',limit:'50'}));
 track(await parity({available:'true',watchlist:'true',limit:'50'}));
 track(await parity({q:'copper',available:'true',limit:'50'}));
 track(await parity({q:'harbor 152',sort:'availability',limit:'5'}));
 track(await parity({q:'harbor 152',sort:'alphabetical',available:'true',limit:'5'}));
}else{
 for(const direction of ['asc','desc'])for(const filter of [{},{available:'true'},{available:'false'},{soon:'true'},{available:'false',soon:'false'}])
  track(await parity({sort:'availability',direction,...filter,limit:direction==='asc'?'20':'50'}));
 for(const filter of [{soon:'false'},{available:'true',soon:'true'}])await parity({sort:'availability',...filter,limit:'50'});
 for(const extra of [{q:'harbor'},{q:'harbor',available:'true'},{q:'ha',soon:'true'},{watchlist:'true'},{watchlist:'false',available:'true'},{genre:'horror',available:'false'},{q:'copper',year_min:'1970',runtime_max:'120'},{q:'zzzz'}]){
  track(await parity({sort:'availability',limit:'12',...extra}));
  // The complete-set plan and the window plan give one sequence.
  track(await parity({sort:'availability',limit:'12',...extra},{setMax:1}));
 }
 for(const filter of [{available:'true'},{available:'false'},{soon:'true'}])for(const extra of [{direction:'desc'},{q:'harbor'},{q:'harbor',sort:'alphabetical'},{q:'harbor 1',sort:'alphabetical',direction:'desc'},{watchlist:'true'},{genre:'horror'},{q:'zzzz'}]){
  track(await parity({limit:'15',...extra,...filter}));
  if(extra.watchlist||extra.sort)track(await parity({limit:'15',...extra,...filter},{setMax:1}));
 }
 // AIR-856: «Недавно изменялись», the default browse order of /films, is driven by the set of a positive filter too.
 for(const filter of [{available:'true'},{soon:'true'}]){
  await parity({sort:'recent',limit:'15',...filter});
  track(await parity({sort:'recent',limit:'15',...filter},{setMax:1}));
 }
 // The watched and rating filters combine with the sort and with the availability filters.
 for(const input of [{sort:'availability',watched:'true'},{sort:'availability',rating_min:'3',available:'false'},{available:'true',watched:'true'},{available:'false',watched:'true'},{soon:'true',rated:'false'},{sort:'availability',watched:'false',direction:'desc'}])
  track(await parity({limit:'10',...input}));
 // Equal values and the smallest page: every boundary between two Films is a page boundary once.
 await parity({sort:'availability',q:'harbor',limit:'1'});
 await parity({sort:'availability',limit:'3'},{workBound:4});
 await parity({sort:'availability',soon:'true',direction:'desc',limit:'2'},{workBound:3});
 await parity({q:'signal',available:'true',limit:'2'},{workBound:3});
}
for(const plan of ['window','relevance','walk','set:gram',...(FULL?[]:['set:availability','personal'])])assert.ok(plans.has(plan),plan+' was exercised: '+[...plans]);
{
 const ties=['tieA','tieB','tieC'].map(name=>world.named[name].id).sort(text),order=await expected({sort:'availability'});
 assert.deepEqual(order.filter(id=>ties.includes(id)),ties,'equal values are in film_id order');
 const reversed=await expected({sort:'availability',direction:'desc'});
 assert.deepEqual(reversed.filter(id=>ties.includes(id)),[...ties].reverse(),'desc reverses the tie as well');
 const missing=order.filter(id=>!answer.get(id).value);
 assert.deepEqual(reversed.slice(-missing.length),missing,'the missing phase keeps its order and its place in both directions');
 assert.ok(!order.includes(world.named.notIndexed.id)&&!answer.has(world.named.notIndexed.id),'a broadcast Film without a catalog row is no result');
}

// ---- 4. One window read per page, whatever the plan and the depth; typed caps ------------------------------------------------------------------
{
 for(const input of [{sort:'availability'},{available:'true'},{sort:'availability',available:'false'},{q:'harbor',available:'true'}]){
  seen.length=0;
  const {body}=await search(input);
  assert.ok(body.items.length===25||body.workBound||!body.next,'the page is full, bounded or the last one');
  if(!engine)assert.equal(windowReads(),1,JSON.stringify(input));
  assert.deepEqual([body.work.availability.statements,body.work.availability.status],[Availability.AVAILABILITY_WINDOW_STATEMENTS,'partial']);
  assert.ok(body.work.availability.reasons.length);
  if(body.next&&!engine){seen.length=0;await search({...input,cursor:body.next});assert.equal(windowReads(),1,'the next page reads the window again and nothing is kept');}
 }
 // Above the row cap the facet is refused with a typed reason: never a cut list.
 const capped={availability:(on,input)=>Availability.openAvailabilityWindow(on,{...input,rowMax:5})};
 assert.deepEqual((await search({sort:'availability'},capped)).body.unavailable,[{kind:'sort',facet:'availability',capability:'unavailable',reason:'window_truncated'}]);
 const cursor=(await search({available:'true',limit:'5'})).body.next;
 assert.equal((await search({available:'true',limit:'5',cursor},capped)).body.unavailable[0].reason,'window_truncated');
 // A complete set: the replay is marked and every window row is attached and accepted. A Film without a known show is then proven, not merely unknown.
 const owner=world.films.find(film=>film.id===world.named.tieA.id);
 const clean=copy(`UPDATE published_epg_generation SET discovery_replayed_at='2026-12-22T10:00:00.000Z' WHERE programme_run_id='${RUN}';DELETE FROM published_epg_show WHERE programme_run_id='${RUN}' AND canonical_film_id IS NOT ${lit(owner.id)}`);
 const complete=(await drain({sort:'availability',limit:'50',q:'harbor'},{},clean.env));
 const model=answers({...world,rows:world.rows.filter(row=>row.stored===owner.id)},NOW,{complete:true});
 assert.ok(complete.items.every(item=>item.availability.coverage.status===model.get(item.filmId).coverage&&item.availability.state===model.get(item.filmId).state));
 assert.ok(complete.items.every(item=>item.availability.coverage.status==='known_only'&&!item.availability.coverage.reasons.length));
 assert.deepEqual(complete.pages[0].work.availability.reasons,[]);
}

// ---- 5. The cursor pins the instant and the published generation ------------------------------------------------------------------------------
{
 const input={sort:'availability',limit:'10'},first=await search(input),cursor=first.body.next;
 const second=await search({...input,cursor});
 clock=NOW+30*HOUR;
 try{
  const later=await search({...input,cursor});
  assert.deepEqual(later.body.items,second.body.items,'later pages answer at the instant of the first');
  assert.equal(later.body.work.availability.asOf,NOW);
  assert.notDeepEqual(idsOf(await search(input)),idsOf(first),'a new traversal answers at its own instant');
 }finally{clock=NOW;}
 const filtered=await search({available:'true',limit:'10'});
 for(const [change,reason] of [[`UPDATE published_epg_authority SET generation=${GENERATION+1}`,'published_generation_moved'],["UPDATE published_epg_authority SET programme_run_id='run-2'",'published_generation_moved'],
  ["UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1",'authority_moved']]){
  const moved=copy(change);
  for(const [query,at] of [[input,cursor],[{available:'true',limit:'10'},filtered.body.next]]){
   const {http,body}=await search({...query,cursor:at},{},moved.env);
   assert.deepEqual([http,body.error],[409,{code:'stale_cursor',reason}],change);
  }
  assert.equal((await search(input,{},moved.env)).http,200,'a new traversal starts on the moved state');
 }
 const basicPage=await search({limit:'10'}),onPublished=copy(`UPDATE published_epg_authority SET generation=${GENERATION+1}`);
 assert.equal((await search({limit:'10',cursor:basicPage.body.next},{},onPublished.env)).http,200,'a basic cursor does not know the published generation');
 const refused=async(query,at,extra)=>{const {http,body}=await search({...query,cursor:at},extra);return [http,body.error.code];};
 assert.deepEqual(await refused({sort:'availability',direction:'desc',limit:'10'},cursor),[400,'cursor_mismatch']);
 assert.deepEqual(await refused({available:'false',limit:'10'},filtered.body.next),[400,'cursor_mismatch']);
 assert.deepEqual(await refused({available:'true',limit:'10'},basicPage.body.next),[400,'cursor_mismatch']);
 assert.deepEqual(await refused(input,cursor,{availability:undefined}),[400,'invalid_cursor'],'the served search does not know such a cursor');
 const payload=Search.decodeFilmSearchCursor(cursor,{availability:true}),{a:_,...unbound}=payload;
 for(const forged of [unbound,{...payload,a:{...payload.a,t:-1}},{...payload,a:{...payload.a,r:''}},{...payload,k:[0,'x','y']},{...payload,k:['x']},{...payload,ph:2}])
  assert.deepEqual(await refused(input,Search.encodeFilmSearchCursor(forged)),[400,'invalid_cursor'],JSON.stringify(forged));
}

// ---- 6. What the domain cannot answer refuses its facet, never the basic search ------------------------------------------------------------------
{
 const cases=[["UPDATE published_epg_authority SET cutover='held'",'published_marker_invalid'],["UPDATE published_epg_authority SET mode='r2'",'published_marker_invalid'],['DELETE FROM published_epg_authority','published_marker_invalid'],
  ['ALTER TABLE published_epg_show RENAME COLUMN source_lid TO source_lid_gone','availability_schema_absent'],['DROP TABLE published_epg_show','canonical_read_unavailable']];
 for(const [change,reason] of cases){
  const broken=copy(change);
  const {http,body}=await search({sort:'availability',available:'true'},{},broken.env),facet={facet:'availability',capability:'unavailable',reason};
  assert.deepEqual([http,body.items,body.next,body.unavailable],[200,[],undefined,[{kind:'sort',...facet},{kind:'filter',...facet}]],change);
  assert.deepEqual([body.capabilities.sorts.availability,body.capabilities.filters.available],['unavailable','unavailable']);
  assert.deepEqual((await search({soon:'true'},{},broken.env)).body.unavailable,[{kind:'filter',...facet}]);
  assert.deepEqual(idsOf(await search({q:'harbor'},{},broken.env)),idsOf(await search({q:'harbor'})),'basic search is independent of '+change);
 }
 // The domain's own typed reasons, one by one. A held Film/Person marker is refused by the search itself first, so it is asked here directly.
 const refused=(on,input,reason)=>assert.rejects(Availability.openAvailabilityWindow(on,input),{code:'availability_unavailable',reason});
 await refused(copy('UPDATE published_epg_authority SET programme_run_id=NULL').env,{nowMs:NOW},'no_published_generation');
 await refused(copy("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").env,{nowMs:NOW},'film_person_held');
 await refused(env,{},'invalid_now');
 await refused({},{nowMs:NOW},'canonical_read_unavailable');
 // One reference-less row of the run: nothing has a proven value, known shows still filter.
 const blind=copy(`UPDATE published_epg_show SET source_lid=NULL,source_tmdb=NULL,canonical_film_id=NULL WHERE rowid=(SELECT MIN(rowid) FROM published_epg_show WHERE programme_run_id='${RUN}' AND canonical_film_id IS NULL)`);
 const unattached=world.rows.findIndex(row=>row.stored===null),model=answers({...world,rows:world.rows.filter((_,i)=>i!==unattached)},NOW,{referenceLess:true});
 const {items:all}=await drain({sort:'availability',limit:'50',...scope},{},blind.env),inScope=(await expected({sort:'availability',...scope})).sort(text);
 assert.deepEqual(all.map(item=>item.filmId),inScope);
 assert.ok(all.every(item=>item.availability.coverage.status==='incomplete'&&item.availability.state===model.get(item.filmId).state));
 assert.deepEqual((await drain({sort:'availability',available:'true',limit:'50',...scope},{},blind.env)).ids,inScope.filter(id=>model.get(id).state==='available'));
}

// ---- 7. Rows appended to the pinned run between pages, without a generation change ------------------------------------------------------------------
// Discovery assigns rows to the pinned run. The cursor stays valid and the keyset stays live: a Film whose availability did not change is seen exactly once; a moved one may be seen twice or not at all.
{
 const live=copy(),order=await expected({sort:'availability',...scope}),seenFirst=world.films.find(item=>item.id===order[2]);
 const quiet=world.films.find(item=>item.indexed&&!world.rows.some(row=>row.owner===item)&&order.includes(item.id));
 const bind=(film,startH,channel)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_lid,source_tmdb,canonical_film_id) VALUES ('${RUN}',${lit(film.lid)},'${channel}',${NOW+startH*HOUR},${NOW+startH*HOUR+HOUR},'C','T','discovery',${lit(film.lid)},${lit(film.tmdb)},${lit(film.id)})`;
 const half=[];
 let cursor=null,step=0;
 do{
  const {http,body}=await search({sort:'availability',limit:FULL?'2':'25',...scope,...(cursor?{cursor}:{})},{},live.env);
  assert.deepEqual([http,body.unavailable,body.error],[200,undefined,undefined]);
  half.push(...idsOf({body}));cursor=body.next??null;
  // One row moves a Film already seen further down; one gives a Film of the missing phase a value that sorts before the cursor.
  if(step++===0)sql(live.file,bind(seenFirst,-2,'late')+';'+bind(quiet,-71,'late2'));
 }while(cursor);
 const moved=[seenFirst.id,quiet.id];
 assert.deepEqual(half.filter(id=>!moved.includes(id)).sort(text),order.filter(id=>!moved.includes(id)).sort(text),'every unmoved Film exactly once');
 assert.ok(!half.includes(quiet.id),'it moved behind the cursor');
 // A new traversal has both at their new places.
 const world2={...world,rows:[...world.rows,...[[seenFirst,-2,'late'],[quiet,-71,'late2']].map(([film,h,channel])=>({run:RUN,owner:film,stored:film.id,start:NOW+h*HOUR,end:NOW+(h+1)*HOUR,lid:film.lid,tmdb:film.tmdb,channel}))]};
 assert.deepEqual((await drain({sort:'availability',limit:'50',...scope},{},live.env)).ids,availabilityOrder(answers(world2),order));
}

// ---- 8. A programme filter is narrowed by the stored facts before the verdicts are computed (AIR-856) -------------------------------------------------
// The scoped window read and the narrowed drivers must answer what the whole read answers: the same items in the same order, through redirects, refused rows and incomplete coverage.
{
 const programme=(on,options)=>readProgrammeSet(on,options);
 // `whole` is the same request with the narrowing taken away from both readers: the reference of the whole window.
 const whole={availability:(on,{narrow:_,...options})=>Availability.openAvailabilityWindow(on,options),programme:(on,{narrow:_,...options})=>programme(on,options)};
 const narrowed=[{genre:'horror'},{genre:'drama',year_min:'1990'},{runtime_max:'100'},{watchlist:'true'},{watched:'true'},{rating_min:'3',rating_max:'4'},{genre:'horror',q:'harbor',sort:'alphabetical'}];
 const programmeFilters=[{sort:'availability',archive:'true'},{sort:'availability',available:'true',direction:'desc'},{sort:'availability',soon:'true'},{sort:'alphabetical',archive:'true'},{sort:'recent',archive:'true'},{sort:'recent',soon:'true'},{q:'harbor',available:'true'}];
 let smaller=0;
 for(const base of programmeFilters)for(const extra of FULL?narrowed.slice(0,1):narrowed){
  if(base.sort==='recent'&&extra.q)continue;
  const input={...base,...extra,limit:'7'};
  for(const options of [undefined,{setMax:1,workBound:9}]){
   const scoped=await drain(input,{programme,...(options?{options}:{})}),reference=await drain(input,{...whole,...(options?{options}:{})});
   assert.deepEqual(scoped.items,reference.items,JSON.stringify([input,options]));
   assert.equal(scoped.pages[0].programme?.state,reference.pages[0].programme?.state);
   assert.equal(scoped.pages[0].work.availability?.status,reference.pages[0].work.availability?.status);
   if(scoped.pages[0].work.availability?.films<reference.pages[0].work.availability?.films)smaller++;
  }
 }
 assert.ok(smaller>0,'the scoped read was exercised');
 // The archive is the `available` state: the same Films in the same order, from one window read, also beside the availability sort.
 for(const sort of ['availability','alphabetical']){
  const archive=await drain({sort,archive:'true',limit:'20'},{programme}),available=await drain({sort,available:'true',limit:'20'});
  assert.deepEqual(archive.ids,available.ids,sort);
  if(!engine){seen.length=0;await search({sort,archive:'true'},{programme});assert.equal(windowReads(),1,'one window read for '+sort);}
 }
 // A negative archive beside the availability sort is the complement.
 const all=(await drain({sort:'availability',limit:'50',...scope},{programme})).ids,inArchive=new Set((await drain({sort:'availability',archive:'true',limit:'50',...scope},{programme})).ids);
 assert.deepEqual((await drain({sort:'availability',archive:'false',limit:'50',...scope},{programme})).ids,all.filter(id=>!inArchive.has(id)));
 // Without a run-wide reason to be partial a refused row of any Film decides the status of the set, so the whole window is read.
 const clean=copy(`UPDATE published_epg_generation SET discovery_replayed_at='2026-12-22T10:00:00.000Z' WHERE programme_run_id='${RUN}';DELETE FROM published_epg_show WHERE programme_run_id='${RUN}' AND (canonical_film_id IS NULL OR (source_lid IS NULL AND source_tmdb IS NULL))`);
 const input={sort:'availability',archive:'true',genre:'horror',limit:'50'};
 const scoped=await drain(input,{programme},clean.env),reference=await drain(input,whole,clean.env);
 assert.deepEqual(scoped.items,reference.items);
 assert.deepEqual([scoped.pages[0].work.availability.films,scoped.pages[0].work.availability.reasons],[reference.pages[0].work.availability.films,reference.pages[0].work.availability.reasons]);
}

// ---- 9. The cost of single pages at production size (local workerd D1) ------------------------------------------------------------------------------------
if(engine){
 const real={displayTitles:undefined};
 const measure=async(name,input,pages=1)=>{
  let cursor=null,taken=null,body=null,wall=0;
  for(let i=0;i<pages;i++){
   engine.take();const started=performance.now();
   ({body}=await search({...input,...(cursor?{cursor}:{})},real));
   assert.ok(body.work,name+' '+JSON.stringify(body));
   wall=performance.now()-started;taken=engine.take();cursor=body.next??null;
   if(!cursor)break;
  }
  console.log(`cost | ${name} | plan ${body.work.plan} | items ${body.items.length} | workBound ${body.workBound} | rows_read ${taken.rowsRead} | statements ${taken.statements} | trips ${taken.trips} | sql ms ${Math.round(taken.sqlMs)} | wall ms ${Math.round(wall)} | window films ${body.work.availability?.films??0}`);
 };
 await measure('basic browse',{});
 await measure('sort, first page',{sort:'availability'});
 await measure('sort desc, first page',{sort:'availability',direction:'desc'});
 await measure('sort, page 5',{sort:'availability'},5);
 await measure('sort + available',{sort:'availability',available:'true'});
 await measure('sort + soon',{sort:'availability',soon:'true'});
 await measure('sort + not available',{sort:'availability',available:'false'});
 await measure('sort + selective q',{sort:'availability',q:'harbor 152'});
 await measure('sort + broad q',{sort:'availability',q:'harbor'});
 await measure('sort + q without a match',{sort:'availability',q:'zzzz'});
 await measure('sort + watchlist',{sort:'availability',watchlist:'true'});
 await measure('available, browse',{available:'true'});
 await measure('soon, browse',{soon:'true'});
 await measure('not available, browse',{available:'false'});
 await measure('available + q (relevance)',{available:'true',q:'harbor'});
 await measure('available + q without a match',{available:'true',q:'zzzz'});
 await measure('available + genre + year',{available:'true',genre:'horror',year_min:'1990'});
 await engine.close();
}
console.log(`film-search-availability: ${traversals} traversals (${requests} requests) equal the brute-force answer over ${world.films.length} Films and ${world.rows.length} shows; plans ${[...plans].sort().join(', ')}`);
