// AIR-856 (ADR 0248 decision 10, ADR 0243 decision 4): the availability filter and sort of the canonical Film search over the page read of the availability reader, on the full migration chain. DORMANT: the
// capability exists only through the injected `deps.availability`; the first section proves that the served search does not have it. Every page sequence is compared with a brute-force answer computed from the
// fixture model (tests/support/film-search-availability-fixture.mjs), not from a reader's SQL. Offline only.
// FILM_SEARCH_AVAILABILITY_FULL=1 runs the same file with the size of a production generation on the local workerd D1 engine and prints the cost of single pages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {CORE_VOLUME,FULL_VOLUME,NOW,HOUR,RUN,GENERATION,buildWorld,writeWorld,answers,availabilityOrder,lit} from './support/film-search-availability-fixture.mjs';
import * as Search from '../src/film-search-reader.js';
import * as Availability from '../src/availability-reader.js';

const FULL=process.env.FILM_SEARCH_AVAILABILITY_FULL==='1';
const world=buildWorld(FULL?FULL_VOLUME:CORE_VOLUME),file=writeWorld(world),answer=answers(world);
const LIMITS={maxBinds:100,compoundSelect:5,exprDepth:100};
const seen=[],standin=target=>d1Standin(target,{...LIMITS,onQuery:text=>{seen.push(text);},onBatch:list=>{seen.push(...list.map(item=>item.text));}});
const engine=FULL?await workerdD1(file):null;
const env={DB:engine?engine.DB:standin(file)};
const copy=change=>{const target=file+'.'+(copy.n=(copy.n||0)+1);fs.copyFileSync(file,target);if(change)sql(target,change);return {file:target,env:{DB:standin(target)}};};
const titles=async ids=>({titles:new Map(ids.map(id=>[id,{value:'Title '+id,tier:'canonical',source:'test'}])),resolverVersion:1});
let clock=NOW;
const deps=(extra={})=>({availability:Availability.openAvailabilityPage,displayTitles:titles,now:()=>clock,...extra});
const search=(input,extra,on=env)=>Search.filmSearchResponse(on,input,deps(extra));
const text=(a,b)=>a<b?-1:a>b?1:0;
const idsOf=page=>page.body.items.map(item=>item.filmId);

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

// ---- 1. Dormant: the served search is unchanged ---------------------------------------------------------------------------------------
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.ok(worker.includes('FilmSearchReader.filmSearchResponse(env,Object.fromEntries(url.searchParams.entries()),{started:filmSearchStartedIds,programme:(searchEnv,options)=>PersonFilmFacts.readProgrammeSet(searchEnv,options)});'),'the route passes no availability dependency, so no capability');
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
 assert.deepEqual(of('manyRows'),['available','incomplete',null]);
 assert.deepEqual(of('staleArchive'),['soon','incomplete',null],'refusing a stale recording leaves the coming show');
 assert.deepEqual(of('staleOnly'),['unavailable','incomplete',null]);
 assert.deepEqual(of('unbound'),['available','incomplete',null]);
 assert.deepEqual(of('unboundOnly'),['unavailable','incomplete',null]);
 for(const name of ['conflict','refuted','fanout'])assert.deepEqual(of(name),['unavailable','incomplete',null]);
 for(const name of ['windowEdge','dayAhead','startedNoEnd'])assert.deepEqual(of(name),['unavailable','known_only',null]);
 assert.deepEqual(of('lastArchiveMs'),['available','known_only',NOW+1]);
 assert.deepEqual(of('insideDay'),['soon','known_only',NOW+24*HOUR-1+105*60000]);
 assert.deepEqual(of('onAir'),['soon','known_only',NOW+75*60000]);
 assert.deepEqual(of('soonNoEnd'),['soon','known_only',Infinity]);
 assert.deepEqual(of('endByRuntime'),['available','known_only',NOW+62*HOUR]);
 assert.deepEqual(of('twoHop'),['available','known_only',NOW+63*HOUR]);
}

// The whole-window read of the same module answers the same, Film by Film. Its one difference is accepted (ADR 0248, amendment of 22 December 2026): it has no row cap per Film, so the capped Film is complete there.
{
 const read=await Availability.readAvailabilityWindow(env,{nowMs:NOW}),byId=new Map(read.films.map(film=>[film.filmId,film])),differ=[];
 assert.equal(read.status,'partial');
 for(const [id,want] of answer){
  const film=byId.get(id),key=film&&Availability.availabilitySortKey(film);
  const got=[film?.availability.state??'unavailable',film?.coverage??null,key?[key.rank,key.valueMs??Infinity]:null];
  if(JSON.stringify(got)!==JSON.stringify([want.state,film?want.coverage:null,want.value]))differ.push([id,...got]);
 }
 assert.deepEqual(differ.map(([id,,coverage])=>[id,coverage]),[[world.named.manyRows.id,'known_only']]);
 assert.ok(read.films.length>100);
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
 // Equal values and the smallest page: every boundary between two Films is a page boundary once.
 await parity({sort:'availability',q:'harbor',limit:'1'});
 await parity({sort:'availability',limit:'3'},{workBound:4});
 await parity({sort:'availability',soon:'true',direction:'desc',limit:'2'},{workBound:3});
 await parity({q:'signal',available:'true',limit:'2'},{workBound:3});
}
for(const plan of ['window','relevance','walk','set:gram'])assert.ok(plans.has(plan),plan+' was exercised: '+[...plans]);
{
 const ties=['tieA','tieB','tieC'].map(name=>world.named[name].id).sort(text),order=await expected({sort:'availability'});
 assert.deepEqual(order.filter(id=>ties.includes(id)),ties,'equal values are in film_id order');
 const reversed=await expected({sort:'availability',direction:'desc'});
 assert.deepEqual(reversed.filter(id=>ties.includes(id)),[...ties].reverse(),'desc reverses the tie as well');
 const missing=order.filter(id=>!answer.get(id).value);
 assert.deepEqual(reversed.slice(-missing.length),missing,'the missing phase keeps its order and its place in both directions');
 assert.ok(!order.includes(world.named.notIndexed.id)&&!answer.has(world.named.notIndexed.id),'a broadcast Film without a catalog row is no result');
}

// ---- 4. Bounded work: a page ends typed and resumable, whatever the statement budget ----------------------------------------------------------
{
 const tight=limit=>(on,input)=>Availability.openAvailabilityPage(on,{...input,statementLimit:limit});
 for(const [limit,input] of [[1,{sort:'availability',q:'harbor',limit:'5',...scope}],[9,{sort:'availability',q:'harbor',limit:'50',...scope}],[12,{available:'false',limit:'50',...(FULL?{q:'harbor'}:{})}]]){
  const {ids,pages}=await drain(input,{availability:tight(limit)});
  assert.deepEqual(ids,await expected(input),'a budget of '+limit+' statements loses and repeats nothing');
  assert.ok(pages.some(page=>page.workBound),'the budget of '+limit+' was the bound');
  if(limit===12)assert.ok(pages[0].items.length>=8,'a small budget is spent on Films it can finish, not on a start of each: '+pages[0].items.length);
 }
 // A Film whose ancestors overflow one walk is its own fan-out only: its neighbours in the same statement are answered as if it were not there.
 const page=await Availability.openAvailabilityPage(env,{nowMs:NOW}),fan=world.named.fanout.id,near=world.named.tieA.id;
 const [first,second]=await page.read([fan,near]);
 assert.deepEqual([first.coverage,second.coverage,second.key.rank],['incomplete','known_only',0]);
 const small=await Availability.openAvailabilityPage(env,{nowMs:NOW,perFilmMax:2}),many=world.named.manyRows.id;
 const [capped,untouched]=await small.read([many,near]);
 assert.deepEqual([capped.reasons,capped.shows.length,capped.key,untouched.coverage],[['cap_exhausted'],2,null,'known_only'],'the row cap is per Film');
 // No request reads more Films than it needs by more than the driver rows it visited.
 for(const input of [{sort:'availability'},{available:'true'},{sort:'availability',available:'false'},{q:'harbor',available:'true'}]){
  const {body}=await search(input);
  assert.ok(body.items.length===25||body.workBound||!body.next,'the page is full, bounded or the last one');
  assert.ok(body.work.availability.filmsRead<=60,JSON.stringify([input,body.work.availability]));
  assert.ok(body.work.availability.statements<=60,JSON.stringify([input,body.work.availability]));
 }
 // In the missing phase the candidates name the valued Films in advance, so one read serves a page although it steps over them.
 let body=null,cursor=null;
 do{({body}=await search({sort:'availability',limit:'10',...scope,...(cursor?{cursor}:{})}));cursor=body.next;}while(Search.decodeFilmSearchCursor(cursor,{availability:true}).ph===0);
 seen.length=0;
 ({body}=await search({sort:'availability',limit:'10',...scope,cursor}));
 assert.ok(body.items.length===10||!body.next);
 if(!engine)assert.deepEqual(['guardFailed','json_array(film,end_ms'].map(part=>seen.filter(query=>query.includes(part)).length),[1,1]);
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
 // One reference-less row of the run: nothing has a proven value, known shows still filter.
 const blind=copy(`UPDATE published_epg_show SET source_lid=NULL,source_tmdb=NULL,canonical_film_id=NULL WHERE rowid=(SELECT MIN(rowid) FROM published_epg_show WHERE programme_run_id='${RUN}' AND canonical_film_id IS NULL)`);
 const unattached=world.rows.findIndex(row=>row.stored===null),model=answers({...world,rows:world.rows.filter((_,i)=>i!==unattached)},NOW,{referenceLess:true});
 const {items:all,pages}=await drain({sort:'availability',limit:'50',...scope},{},blind.env),inScope=(await expected({sort:'availability',...scope})).sort(text);
 for(const page of pages)assert.equal(page.work.availability.filmsRead,page.items.length,'no Film is read for a value it cannot have');
 assert.deepEqual(all.map(item=>item.filmId),inScope);
 assert.ok(all.every(item=>item.availability.coverage.status==='incomplete'&&item.availability.state===model.get(item.filmId).state));
 assert.deepEqual((await drain({sort:'availability',available:'true',limit:'50',...scope},{},blind.env)).ids,inScope.filter(id=>model.get(id).state==='available'));
}

// ---- 7. What moves while a traversal runs ----------------------------------------------------------------------------------------------------------
{
 // A row bound between the candidates and the answers of one request: the order of that page is no longer one order, so the request ends typed and its repetition is right.
 const raced=copy(),order=await expected({sort:'availability',...scope}),target=order[2],film=world.films.find(item=>item.id===target);
 const bind=`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_lid,source_tmdb,canonical_film_id) VALUES ('${RUN}',${lit(film.lid)},'late',${NOW-3*HOUR},${NOW-HOUR},'C','T','discovery',${lit(film.lid)},${lit(film.tmdb)},${lit(film.id)})`;
 let done=false;
 const racing={DB:d1Standin(raced.file,{...LIMITS,onQuery:async query=>{if(!done&&query.includes('guardFailed')){done=true;sql(raced.file,bind);}}})};
 const torn=await search({sort:'availability',limit:'5',...scope},{},racing);
 assert.ok(done);
 assert.deepEqual([torn.http,torn.body.items,torn.body.unavailable[0].reason],[200,[],'availability_moved']);
 const world2={...world,rows:[...world.rows,{run:RUN,owner:film,stored:film.id,start:NOW-3*HOUR,end:NOW-HOUR,lid:film.lid,tmdb:film.tmdb,channel:'late'}]},model=answers(world2);
 assert.deepEqual((await drain({sort:'availability',limit:'50',...scope},{},raced.env)).ids,availabilityOrder(model,order));
 // The ledger moves after the verdict and before the snapshot: the guard refuses the mixed read.
 const ledger=copy();done=false;
 const refute=`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) VALUES ('${'c'.repeat(64)}',${lit(film.id)},'letterboxd_lid',${lit(film.lid)},'same_work','tmdb_movie',${lit(film.tmdb)},'refutes','ratings_diary','page_check','${'d'.repeat(64)}','2026-12-22T10:00:00.000Z','live','req-9','2026-12-22T10:00:00.000Z')`;
 const fencing={DB:d1Standin(ledger.file,{...LIMITS,onQuery:async query=>{if(!done&&query.includes('guardFailed')){done=true;sql(ledger.file,refute);}}})};
 assert.equal((await search({sort:'availability',limit:'5',...scope},{},fencing)).body.unavailable[0].reason,'identity_moved');
 // The generation flips after the first statement: the closing fence refuses the page.
 const flipped=copy();done=false;
 const flipping={DB:d1Standin(flipped.file,{...LIMITS,onQuery:async query=>{if(!done&&query.includes('json_array(film,end_ms')){done=true;sql(flipped.file,`UPDATE published_epg_authority SET generation=${GENERATION+1}`);}}})};
 assert.equal((await search({q:'zzzz',available:'true'},{},flipping)).body.unavailable,undefined,'nothing was read for a query without a match');
 assert.equal((await search({sort:'availability',limit:'5'},{},flipping)).body.unavailable[0].reason,'generation_moved','the snapshot sees the flip');
 // A page whose candidates rule every Film out reads no snapshot: only the closing fence can refuse it.
 const quiet=copy();done=false;
 const quieting={DB:d1Standin(quiet.file,{...LIMITS,onQuery:async query=>{if(!done&&query.includes('json_array(film,end_ms')){done=true;sql(quiet.file,`UPDATE published_epg_authority SET generation=${GENERATION+1}`);}}})};
 const none=await search({q:world.named.windowEdge.title,available:'true'},{},quieting);
 assert.ok(done);
 assert.deepEqual([none.body.items,none.body.unavailable?.[0].reason],[[],'generation_moved']);
 // Between pages: a Film that moves may be seen twice or not at all; every other Film is seen exactly once.
 const live=copy(),half=[];
 let cursor=null,step=0;
 do{
  const {body}=await search({sort:'availability',limit:'25',...scope,...(cursor?{cursor}:{})},{},live.env);
  half.push(...idsOf({body}));cursor=body.next??null;
  if(step++===0)sql(live.file,bind.replace(`'late'`,`'late2'`));
 }while(cursor);
 const still=order.filter(id=>id!==film.id);
 assert.deepEqual(half.filter(id=>id!==film.id).sort(text),still.sort(text));
}

// ---- 8. Plans on the real schema, without statistics ---------------------------------------------------------------------------------------------------
{
 assert.deepEqual(sql(file,"SELECT name FROM sqlite_master WHERE name='sqlite_stat1'"),[],'as in production, the planner has no statistics');
 const explain=(query,params)=>{let i=0;const out=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+query.replace(/\?/g,()=>lit(params[i++]))+';',encoding:'utf8'});assert.equal(out.status,0,out.stderr);assert.equal(i,params.length);return String(out.stdout);};
 const window=explain(Availability.AVAILABILITY_WINDOW_CANDIDATES_SQL,[RUN,NOW-72*HOUR,NOW+24*HOUR]);
 assert.match(window,/SEARCH s USING INDEX published_epg_show_by_generation \(programme_run_id=\? AND start_ms>\? AND start_ms<\?\)/);
 const films=explain(Availability.AVAILABILITY_FILM_CANDIDATES_SQL,[JSON.stringify([world.films[0].id]),RUN,NOW-72*HOUR,NOW+24*HOUR]);
 assert.match(films,/SEARCH s USING INDEX published_epg_show_by_film \(canonical_film_id=\? AND programme_run_id=\? AND start_ms>\? AND start_ms<\?\)/);
 const roots=JSON.stringify([[world.films[0].id,world.films[0].id]]);
 const snapshot=explain(Availability.availabilityByFilmSnapshotSql(18,null,true),[roots,RUN,NOW-72*HOUR,NOW+24*HOUR,51,52,'[]',RUN,'[]',RUN,RUN,'[]',RUN,NOW-72*HOUR,NOW+24*HOUR]);
 assert.equal(snapshot.match(/published_epg_show_by_film \(canonical_film_id=\? AND programme_run_id=\? AND start_ms>\? AND start_ms<\?\)/g).length,2);
 for(const plan of [window,films,snapshot])assert.doesNotMatch(plan,/SCAN (s|r|n|film|film_metadata|film_redirect|published_epg_show|film_search_sort)\b/);
}

// ---- 9. The cost of single pages at production size (local workerd D1) ------------------------------------------------------------------------------------
if(engine){
 const real={displayTitles:undefined};
 const measure=async(name,input,pages=1)=>{
  let cursor=null,taken=null,body=null,wall=0;
  for(let i=0;i<pages;i++){
   engine.take();const started=performance.now();
   ({body}=await search({...input,...(cursor?{cursor}:{})},real));
   wall=performance.now()-started;taken=engine.take();cursor=body.next??null;
   if(!cursor)break;
  }
  console.log(`cost | ${name} | plan ${body.work.plan} | items ${body.items.length} | workBound ${body.workBound} | rows_read ${taken.rowsRead} | statements ${taken.statements} | trips ${taken.trips} | sql ms ${Math.round(taken.sqlMs)} | wall ms ${Math.round(wall)} | films read ${body.work.availability?.filmsRead??0}`);
 };
 await measure('basic browse',{});
 await measure('sort, first page',{sort:'availability'});
 await measure('sort desc, first page',{sort:'availability',direction:'desc'});
 await measure('sort, page 150',{sort:'availability'},150);
 await measure('sort, missing phase (page 290)',{sort:'availability'},290);
 await measure('sort + available',{sort:'availability',available:'true'});
 await measure('sort + available, last pages',{sort:'availability',available:'true'},240);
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
