// AIR-997 (ADR 0271 decisions 2, 3, 5, 7): the public Person detail and filmography over the REAL migration chain (sqlite D1 stand-in), every answer checked by the frozen-shape validator.
// The Person search index is never installed here. Synthetic data only: no network, no provider, no write.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import * as Shape from './support/person-catalog-shapes.mjs';
import {world,canonize,seedPerson,ownerName,credit,exec,rows,merge,counting,rev,writeEnv,AT,q} from './support/person-search-fixture.mjs';
import {GUIDE_CARDS_MAX,guideFilmCards,filmCardFacts,filmPredictionMarks,filmPredictionRatings,personPageDetail,personPageFilmography,personPageStats,personPageToWatch,latinNameOf} from '../src/person-page-route.js';
import {addStuckPersonPaths,personPaths,PERSON_STORED_NUMBERS_SQL,PERSON_NUMBERS_SQL,PERSON_RECORDS_SQL,PERSON_LATIN_SQL,filmPersonPathSpecs} from '../src/person-path.js';
import {originalName,projectAliases} from '../src/domain/canonical-person-read-model.js';
import {PERSON_ORIGINAL_SQL} from '../src/film-person-authority.js';
import {holderSql} from '../src/canonical-person-key.js';
import {readPersonGate} from '../src/canonical-person-reader.js';
import {personDocumentStatus} from '../src/person-document-route.js';
import {personFilmsByYearSql} from '../src/person-filmography-reader.js';
import {createPredictionViewRead} from '../src/prediction-view-reader.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Facts from '../src/person-film-facts.js';

globalThis.fetch=()=>{throw new Error('network is forbidden for the Person routes');};
const NOW=Date.parse('2026-12-22T10:00:00.000Z'),H=3600000;
const TA='person:tmdb_actor/190',TD='person:tmdb_director/190',ROLE='person:tmdb_actor/555',BARE='person:tmdb_actor/700',NONE='person:tmdb_actor/701',UNUSABLE='person:tmdb_actor/702',RET='person:tmdb_actor/703',XA='person:tmdb_actor/810',XD='person:actor/zed-split';
const N=60,id=n=>'film:tmdb:'+(1000+n),F=Array.from({length:N},(_,n)=>id(n));
const file=world();
for(const [person,names] of [[TA,['Clint Eastwood']],[TD,['Clint Eastwood']],[ROLE,['Lone Actor']],[XA,['Zed Split']],[XD,['Zed Split']],[BARE,[]],[NONE,['No Films']],[UNUSABLE,['Bad Portrait']],[RET,['Retired Credit']]])await seedPerson(file,person,names);
ownerName(file,TA,'Клинт Иствуд');
// Films 0..56 have the years 1970..2026 (two of 1990), 57..59 have no year. Every Film has one trusted TMDB claim.
const yearOf=n=>n>=57?null:n===21?1990:1970+n;
exec(file,F.map((film,n)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(film)},1,${q('tmdb:'+(1000+n))},${q(n===9?null:'Original '+n)},'${AT}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film)},'tmdb','${1000+n}',1,0);`
 +`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(film)},1,'${AT}');`
 +(n===58?'':`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${q(film)},1,${yearOf(n)??'NULL'},100,NULL,${n?q('https://image.tmdb.org/t/p/w342/'+n+'.jpg'):'NULL'},NULL,'["Drama"]',NULL,'{}',NULL,NULL,'${AT}');`)).join('\n'));
exec(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(F[56])},'localization','provisional','wikidata','p','{"sources":[]}','Последний фильм','automatic','${AT}');
 INSERT INTO film (id,contract_version,updated_at) VALUES ('film:r/gone',1,'${AT}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:r/gone',${q(F[0])},'${AT}');`);
// The human directs 0..39 (odd ones twice) and acts in 30..59: 30..39 carry both roles.
exec(file,[...F.slice(0,40).map((film,n)=>credit(TD,TD,film,'director',0)+(n%2?credit(TD,TD,film,'director',1):'')),...F.slice(30).map(film=>credit(TA,TA,film,'actor')),
 credit(ROLE,ROLE,F[3],'actor'),...[2,3,4].map(n=>credit(XA,XA,F[n],'actor')),...[2,3].map(n=>credit(XD,XD,F[n],'actor')),credit(BARE,BARE,F[4],'actor'),credit(RET,RET,'film:r/gone','actor'),credit(RET,RET,F[8],'actor')].join('\n'));
const portrait=(person,status,reference)=>`INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at) VALUES (${q(person)},${q(person)},'tmdb','${status}',${q(reference)},'TMDB API Terms of Use','https://www.themoviedb.org/api-terms-of-use','TMDB','${AT}','${AT}');`;
exec(file,portrait(TA,'present','https://image.tmdb.org/t/p/w500/clint.jpg')+portrait(UNUSABLE,'unusable',null));
// Personal: 50 watched, 51 only rated, 52 explicitly not watched but rated, 53 explicitly not watched, 54 an open source observation (partial), 55 an open conflict beside a stored watched fact.
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const fact=(n,kind,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F[n])},'${kind}',${value},'${AT}','owner','k${n}','${sha(kind+n)}',1,'${AT}');`;
const open=(n,status)=>`INSERT INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,value,observed_at,source,recorded_at) VALUES ('s${n}','watched','${sha('o'+n)}','tmdb','${1000+n}','${status}',${status==='conflict'?"'x'":'NULL'},1,'${AT}','letterboxd_films_list','${AT}');`;
exec(file,`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,'${AT}');`
 +fact(50,'watched',1)+fact(51,'rating',4.5)+fact(52,'watched',0)+fact(52,'rating',3)+fact(53,'watched',0)+open(54,'pending')+fact(55,'watched',1)+open(55,'conflict'));
exec(file,`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F[50])},'${AT}'),(${q(F[10])},'${AT}');`);
// The pinned run completed its Discovery replay: without that mark the programme set is incomplete.
const replayed=`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-1','published','${AT}','${'a'.repeat(64)}','${AT}','${AT}');`;
// Programme: 40 ended two hours ago (archive), 41 starts in three hours (soon), 42 ended long before the window.
const show=(n,start)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES ('run-1','tmdb_${1000+n}','c1',${start},${start+2*H},'C','T','title_year',NULL,NULL,'${1000+n}',${q(F[n])});`;
exec(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5;"+replayed+show(40,NOW-4*H)+show(41,NOW+3*H)+show(42,NOW-200*H));
await merge(file,[TA,TD]);
// ADR 0311: the view of migration 0113, empty; this world is not built from the migrations.
exec(file,'CREATE VIEW film_removed AS SELECT NULL AS film_id WHERE 0');
const SURVIVOR=rows(file,`SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id,SOURCE=SURVIVOR===TA?TD:TA;
canonize(file);

// The documented cost of the `/person/<id>` document (docs/reference/api/catalog.md): [statements, sequential round trips].
const DOCUMENT={found:[10,7],redirected:[10,7],absent:[9,6]};
const seg=encodeURIComponent,copy=(name,sql='')=>{const next=file.replace(/\.sqlite$/,'-'+name+'.sqlite');fs.copyFileSync(file,next);if(sql)exec(next,sql);return next;};
const detail=async(env,person)=>{const answer=await personPageDetail(env,seg(person));Shape.detail(answer.body);return answer;};
const list=async(env,person,params={},deps={})=>{const answer=await personPageFilmography(env,seg(person),new URLSearchParams(params),{nowMs:NOW,...deps});Shape.filmography(answer.body);return answer;};
const walk=async(env,person,params={})=>{const films=[];let next=null,pages=0;do{const {status,body}=await list(env,person,{...params,...(next?{cursor:next}:{})});assert.equal(status,200,body.reason);films.push(...body.films);next=body.next??null;assert.ok(++pages<40);}while(next);return {films,pages};};
const ids=films=>films.map(film=>film.filmId);
const broken=(source,from,to='no_such_table')=>({DB:d1Standin(source,{rewrite:text=>text.replaceAll(from,to)})});
// Sequential D1 round trips: every statement or batch issued before the shared timer fires belongs to one round, so concurrent reads count once and a chain of awaits counts each step.
const rounds=source=>{
 const seen={rounds:0,statements:0};let open=null;
 const join=()=>open??=new Promise(resolve=>{seen.rounds++;setTimeout(()=>{open=null;resolve();},12);});
 return {seen,env:{DB:d1Standin(source,{onQuery:()=>{seen.statements++;return join();},onBatch:list=>{seen.statements+=list.length;return join();}})}};
};
// Runs `act` once, right before the first statement (or batch) that matches: a writer that lands in the middle of a request.
const during=(name,match,sql)=>{
 const target=copy(name);let done=false;
 const act=texts=>{if(!done&&texts.some(text=>match.test(text))){done=true;exec(target,sql);}};
 return {env:{DB:d1Standin(target,{onQuery:text=>act([text]),onBatch:batch=>act(batch.map(item=>item.text))})},fired:()=>done};
};
const forge=(token,change)=>Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(token,'base64url')),...change})).toString('base64url');
const before=sha(fs.readFileSync(file));
const {env,seen,stats}=counting(file);

// ---- detail ----
{
 const {status,body}=await detail(env,SURVIVOR);
 assert.deepEqual([status,body.verdict,body.personId],[200,'found',SURVIVOR]);
 assert.deepEqual([body.person.name,body.person.originalName,[...body.person.roles].sort()],['Клинт Иствуд','Clint Eastwood',['actor','director']]);
 assert.equal(body.person.latinName,'Clint Eastwood');
 assert.deepEqual(body.person.counters,{films:N,watched:4},'distinct Films in any role; a rating counts, also beside an explicit false; an explicit false alone does not');
 assert.deepEqual([body.person.portrait.status,body.person.portrait.reference],['present','https://image.tmdb.org/t/p/w500/clint.jpg']);
 const moved=await detail(env,SOURCE);
 assert.deepEqual([moved.status,moved.body.verdict,moved.body.requestedId,moved.body.personId],[200,'redirected',SOURCE,SURVIVOR]);
 const unnamed=(await detail(env,BARE)).body;
 assert.deepEqual([unnamed.verdict,unnamed.person.name,unnamed.person.originalName,unnamed.person.portrait.status],['found',null,null,'absent'],'an unnamed Person opens by direct link');
 assert.deepEqual((await detail(env,NONE)).body.person.counters,{films:0,watched:0},'a known zero is 0');
 const unusable=(await detail(env,UNUSABLE)).body.person.portrait;
 assert.deepEqual([unusable.status,unusable.reference],['unusable',null]);
 const absent=await detail(env,'person:tmdb_actor/424242');
 assert.deepEqual([absent.status,absent.body.reason],[404,'person_has_no_record']);
 for(const bad of ['Clint','tmdb_person:190','x'.repeat(1100)])assert.equal((await detail(env,bad)).status,400,bad);
 assert.equal((await personPageDetail(env,'%E0%A4%A')).status,400);
 assert.deepEqual((await detail(env,RET)).body.person.counters,{films:null,watched:null},'a credit of a retired Film makes the distinct count unknown');
}

// ---- filmography: complete, one row per Film, year order both ways, unknown year last ----
{
 const {films,pages}=await walk(env,SURVIVOR,{limit:'7'});
 assert.ok(pages>8);
 const byYear=sign=>[...F.slice(0,57)].sort((a,b)=>sign*(yearOf(F.indexOf(a))-yearOf(F.indexOf(b)))||(a<b?-1:1));
 assert.deepEqual(ids(films),[...byYear(-1),...F.slice(57)],'every distinct Film once, new to old, no year last');
 const old=await walk(env,SURVIVOR,{limit:'9',order:'old'});
 assert.deepEqual(ids(old.films),[...byYear(1),...F.slice(57)],'old to new, no year still last');
 const row=n=>films.find(film=>film.filmId===F[n]);
 assert.deepEqual([row(35).roles,row(1).roles,row(45).roles],[['director','actor'],['director'],['actor']],'both roles on one row, duplicate credits collapsed');
 assert.deepEqual([row(56).title,row(56).titleState,row(5).title,row(5).titleState,row(5).originalTitle,row(9).originalTitle],['Последний фильм','resolved',null,'title_missing','Original 5',null]);
 assert.deepEqual([row(58).year,row(58).poster,row(0).poster],[null,null,null]);
 assert.deepEqual([50,51,52,53,54,55].map(n=>[row(n).watched.mark,row(n).watched.coverage,row(n).rating.value]),
  [['watched','complete',null],['watched','complete',4.5],['watched','complete',3],['unmarked','complete',null],['unmarked','partial',null],['watched','conflict',null]]);
 assert.deepEqual([row(50).watchlist,row(51).watchlist],[true,false]);
 assert.deepEqual([row(40).programme,row(41).programme,row(42).programme,row(43).programme],['archive','soon',null,null]);
 assert.equal((await list(env,SURVIVOR)).body.programme.state,'complete','the marks of a page are a complete read of its Films');
 assert.ok(films.every(film=>film.prediction.state==='unavailable'),'no prediction route: typed, never a substitute');
 // AIR-1030: directors by the canonical credit name, stored genres, and link facts from trusted claims only.
 assert.deepEqual([row(45).directors,row(58).genres,row(1).genres],[[],[],['Drama']]);
 assert.deepEqual([row(35).directors.length,row(1).directors.length],[1,1],'duplicate credits of one holder give one name');
 assert.equal(row(1).directors[0],'Клинт Иствуд');
 assert.deepEqual([row(1).tmdbId,row(1).letterboxdLid],['1001',null]);
 const claims=copy('claims',`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(F[56])},'letterboxd','aB1',1,0),(${q(F[55])},'letterboxd','cD2',0,0),(${q(F[54])},'letterboxd','eF3',1,1);`);
 const linked=(await list({DB:d1Standin(claims)},SURVIVOR,{limit:'3'})).body.films;
 assert.deepEqual(linked.map(film=>film.letterboxdLid),['aB1',null,null]);
 const failed=(await list(broken(file,'ROW_NUMBER() OVER (PARTITION BY film_id','NO_SUCH() OVER (PARTITION BY film_id'),SURVIVOR,{limit:'3'})).body;
 assert.deepEqual(failed.films?.map(film=>film.directors),[null,null,null],'a failed optional read leaves the list');
 const unlinked=(await list(broken(file,'HAVING COUNT(*)=1','HAVING NO_SUCH()'),SURVIVOR,{limit:'3'})).body;
 assert.deepEqual(unlinked.films.map(film=>film.tmdbId),[null,null,null]);
 const redirected=(await list(env,SOURCE,{limit:'2'})).body;
 assert.deepEqual([redirected.verdict,redirected.requestedId,redirected.personId],['redirected',SOURCE,SURVIVOR]);
 // The screen replaces the address on a redirect and sends the retired id's `next` to the survivor: the walk goes on with no gap, repeat or stale error, filtered or not.
 for(const params of [{},{role:'actor',order:'old',status:'unmarked'}]){
  const start=await list(env,SOURCE,{limit:'7',...params});assert.deepEqual([start.status,start.body.verdict],[200,'redirected']);
  const second=await list(env,SURVIVOR,{limit:'7',...params,cursor:start.body.next});
  assert.deepEqual([second.status,second.body.verdict,second.body.reason],[200,'found',undefined]);
  const joined=[...start.body.films,...second.body.films];
  for(let next=second.body.next;next;){const {status,body}=await list(env,SURVIVOR,{limit:'7',...params,cursor:next});assert.equal(status,200);joined.push(...body.films);next=body.next;}
  assert.deepEqual(ids(joined),ids((await walk(env,SURVIVOR,params)).films));
 }
 const none=(await list(env,NONE)).body;
 assert.deepEqual([none.films,none.programme.state],[[],'complete']);
}

// ---- filters before LIMIT over the whole filmography, combined with AND ----
{
 const set=async params=>ids((await walk(env,SURVIVOR,{limit:'3',...params})).films).sort();
 assert.deepEqual(await set({role:'actor'}),F.slice(30));
 assert.deepEqual((await walk(env,SURVIVOR,{role:'actor'})).films.find(film=>film.filmId===F[35]).roles,['director','actor'],'a role filter keeps every role of the row');
 const watched=[50,51,52,55].map(n=>F[n]);
 assert.deepEqual(await set({status:'watched'}),watched);
 assert.deepEqual(await set({status:'unmarked'}),F.filter(film=>!watched.includes(film)),'unmarked is the exact complement');
 assert.deepEqual(await set({watchlist:'1'}),[F[10],F[50]]);
 assert.deepEqual(await set({programme:'1'}),[F[40],F[41]]);
 assert.deepEqual(await set({watchlist:'1',status:'watched'}),[F[50]]);
 assert.deepEqual(await set({watchlist:'1',status:'watched',role:'director'}),[]);
 for(const [params,reason] of [[{role:'both'},'invalid_role'],[{status:'no'},'invalid_status'],[{watchlist:'yes'},'invalid_watchlist'],[{order:'x'},'invalid_order'],[{limit:'51'},'invalid_limit'],[{limit:'0'},'invalid_limit']]){
  const answer=await list(env,SURVIVOR,params);assert.deepEqual([answer.status,answer.body.reason],[400,reason]);
 }
}

// ---- cursors ----
{
 const next=(await list(env,SURVIVOR,{limit:'5'})).body.next;
 for(const [person,params] of [[SURVIVOR,{order:'old'}],[SURVIVOR,{role:'actor'}],[SURVIVOR,{status:'watched'}],[ROLE,{}]]){
  const answer=await list(env,person,{...params,cursor:next});assert.deepEqual([answer.status,answer.body.reason],[400,'person_cursor_invalid'],JSON.stringify(params));
 }
 assert.equal((await list(env,SURVIVOR,{cursor:'garbage!'})).body.reason,'person_cursor_invalid');
 for(const p of ['nobody','person:','person:'+'x'.repeat(400),'person:tmdb_actor/424242']){const forged=await list(env,SURVIVOR,{limit:'5',cursor:forge(next,{p})});assert.deepEqual([forged.status,forged.body.reason],[400,'person_cursor_invalid'],p.slice(0,30));}
 const gone=await list(env,'person:tmdb_actor/424242',{limit:'5',cursor:next});
 assert.deepEqual([gone.status,gone.body.reason],[503,'person_cursor_stale'],'a walk whose Person is gone is stale, not a proven absence');
 assert.equal((await list(env,'person:tmdb_actor/424242')).status,404);
 // Two Persons merge between two pages: the cursor is stale under the survivor id and under the retired one.
 const walks=[XA,XD].map(async person=>[person,(await list(env,person,{limit:'1'})).body.next]),later=copy('merged');
 await Members.mergePersons(writeEnv(later),{mergeId:'m:later',personIds:[XA,XD],expectedRevisions:{[XA]:rev(later,XA),[XD]:rev(later,XD)},basis:'co_credit',evidence:{films:[F[2]],names:['zed split']},at:AT});
 for(const [person,cursor] of await Promise.all(walks)){
  const stale=await list({DB:d1Standin(later)},person,{cursor});
  assert.deepEqual([stale.status,stale.body.reason],[503,'person_cursor_stale'],person);
 }
}

// ---- a retired Film among the credits is refused, never served or dropped ----
for(const params of [{},{status:'unmarked'},{watchlist:'1'}]){const answer=await list(env,RET,params);assert.deepEqual([answer.status,answer.body.reason],[503,'person_filmography_noncanonical'],JSON.stringify(params));}

// ---- partial domain failures: a mark is typed, a filter over the unreadable domain refuses ----
{
 const closed={DB:d1Standin(copy('closed',"UPDATE personal_stage SET state='held' WHERE stage='A';"))};
 assert.deepEqual((await detail(closed,SURVIVOR)).body.person.counters,{films:N,watched:null},'unknown is null, never 0');
 const page=(await list(closed,SURVIVOR)).body;
 assert.ok(page.films.every(film=>film.watched.mark==='unavailable'&&film.rating.state==='unavailable'&&typeof film.watchlist==='boolean'));
 for(const status of ['watched','unmarked'])assert.equal((await list(closed,SURVIVOR,{status})).status,503);
 assert.equal((await list(closed,SURVIVOR,{watchlist:'1'})).status,200,'another domain still filters');
 const unlisted=broken(file,'watchlist_membership_authority');
 assert.ok((await list(unlisted,SURVIVOR)).body.films.every(film=>film.watchlist===null));
 assert.equal((await list(unlisted,SURVIVOR,{watchlist:'1'})).body.reason,'watchlist_unavailable');
 // The membership read alone fails while its marker is readable: null, never false.
 const lost=(await list(broken(file,'FROM watchlist_film WHERE film_id IN','FROM no_such_table WHERE film_id IN'),SURVIVOR,{limit:'50'})).body;
 assert.ok(lost.films.length===50&&lost.films.every(film=>film.watchlist===null),'a failed Watchlist read is unknown');
 const dark={DB:d1Standin(copy('dark',"UPDATE published_epg_authority SET cutover='held';"))};
 const unmarked=(await list(dark,SURVIVOR)).body;
 assert.equal(unmarked.programme.state,'incomplete');assert.ok(unmarked.films.every(film=>film.programme===null));
 const refused=await list(dark,SURVIVOR,{programme:'1'});
 assert.deepEqual([refused.status,refused.body.reason],[503,'programme_unavailable']);
 // One row without a reference: the known members are still served, the coverage says incomplete.
 const gap={DB:d1Standin(copy('gap',`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis) VALUES ('run-1','X','c9',${NOW},${NOW+H},'C','T','title_year');`))};
 const known=(await list(gap,SURVIVOR,{programme:'1'})).body;
 assert.deepEqual([known.programme.state,ids(known.films).sort()],['incomplete',[F[40],F[41]]]);
 assert.equal((await detail(broken(file,'p.license_url','p.no_such_column'),SURVIVOR)).body.person.portrait.status,'unavailable');
 assert.equal((await detail({DB:d1Standin(copy('legacy',"UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;"))},SURVIVOR)).body.reason,'person_authority_legacy');
 const held={DB:d1Standin(copy('held',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;"))};
 assert.deepEqual([(await detail(held,SURVIVOR)).body.reason,(await list(held,SURVIVOR)).status],['film_person_held',503]);
 assert.equal((await detail({},SURVIVOR)).status,503);
 assert.equal((await detail({DB:d1Standin(copy('partial','DROP TRIGGER person_key_claim_evidence;'))},SURVIVOR)).body.reason,'canonical_person_schema');
}

// ---- fences: a write in the middle of a request never yields a mixed answer ----
{
 const refusedBy=async(world,reason,ask)=>{const answer=await ask(world.env);assert.ok(world.fired(),reason+' hook ran');assert.deepEqual([answer.status,answer.body.reason],[503,reason]);};
 const PAGE=/ORDER BY m\.year IS NULL/,flip="UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1;UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;";
 const stage="INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',4,4,'"+AT+"');";
 await refusedBy(during('mid-member',PAGE,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/999','tmdb_actor/999',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/999',${q(SURVIVOR)},'tmdb','${AT}','${AT}');`),'person_moved',world=>list(world,SURVIVOR));
 await refusedBy(during('mid-authority',PAGE,flip),'person_authority_moved',world=>list(world,SURVIVOR));
 await refusedBy(during('mid-detail',/(FROM|JOIN) person_portrait_source/,flip),'person_authority_moved',world=>detail(world,SURVIVOR));
 // The marker read itself fails, at the opening gate (shared with the Admin routes) or at the closing one: never read as open.
 const deaf=from=>{let reads=0;return {DB:d1Standin(file,{onQuery:text=>{if(/FROM film_person_authority\b/.test(text)&&++reads>=from)throw new Error('D1 is down');}}),reads:()=>reads};};
 await assert.rejects(readPersonGate(deaf(1)),{code:'film_person_unavailable'});
 const healthy=deaf(Infinity);assert.equal((await detail(healthy,SURVIVOR)).status,200);
 for(const from of [1,healthy.reads()]){
  const world=deaf(from),answer=await detail(world,SURVIVOR);
  assert.ok(from>0&&world.reads()>=from);assert.deepEqual([answer.status,answer.body.reason],[503,'film_person_unavailable'],'marker read '+from);
 }
 // Held and reopened between the two gates: the generation alone tells.
 const reopen="UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;";
 await refusedBy(during('mid-marker',/(FROM|JOIN) person_portrait_source/,reopen),'person_authority_moved',world=>detail(world,SURVIVOR));
 await refusedBy(during('mid-facts',PAGE,stage),'film_facts_moved',world=>list(world,SURVIVOR));
 const counted=during('mid-counters',/COUNT\(\*\) AS films/,stage),answer=await detail(counted.env,SURVIVOR);
 assert.ok(counted.fired());assert.deepEqual([answer.status,answer.body.person.counters],[200,{films:N,watched:null}],'a count over a moved authority is unknown');
 // The document: neither an absence nor a redirect survives a moved authority.
 for(const person of ['person:tmdb_actor/424242',SOURCE]){
  const world=during('mid-doc-'+person.length,/FROM person_redirect/,flip),status=await personDocumentStatus(world.env,seg(person),new URL('https://x.test/person/x'));
  assert.ok(world.fired());assert.deepEqual(status,{status:200,location:null});
 }
}

// ---- AIR-1020: statistics over the whole filmography ----
{
 const stats=async(env,person)=>{const answer=await personPageStats(env,seg(person));Shape.stats(answer.body);return answer;};
 const toWatch=async(env,person)=>{const answer=await personPageToWatch(env,seg(person),{nowMs:NOW});Shape.toWatch(answer.body);return answer;};
 const {status,body}=await stats(env,SURVIVOR);
 assert.deepEqual([status,body.watched],[200,{films:N,watched:4,uncertain:1}],'60 films, more than a page; 54 is partial and unmarked');
 const {histogram,best,worst,...ratings}=body.ratings;
 assert.deepEqual(ratings,{count:2,average:3.75,unread:2},'two ratings; a partial and a conflicting film are unknown, not unrated');
 assert.deepEqual(histogram,[0,0,0,0,0,1,0,0,1,0]);
 assert.deepEqual([best.value,best.film.filmId,best.more,worst.value,worst.film.filmId,worst.more],[4.5,F[51],0,3,F[52],0]);
 assert.deepEqual([(await stats(env,SOURCE)).body.verdict,(await stats(env,SOURCE)).body.personId],['redirected',SURVIVOR]);
 // Ties: the newest year is shown, the rest are counted. All ratings equal: best and worst are the same set.
 const tied={DB:d1Standin(copy('tied',fact(1,'rating',5)+fact(2,'rating',5)+fact(56,'rating',5)+fact(57,'rating',1)+fact(3,'rating',0.5)+fact(4,'rating',0.5)))};
 const t=(await stats(tied,SURVIVOR)).body.ratings;
 assert.deepEqual([t.best.film.filmId,t.best.film.title,t.best.more,t.worst.film.filmId,t.worst.more,t.count],[F[56],'Последний фильм',2,F[4],1,8]);
 assert.deepEqual([t.histogram[0],t.histogram[1],t.histogram[9]],[2,1,3]);
 const none=(await stats(env,NONE)).body;
 assert.deepEqual([none.watched,none.ratings.count,none.ratings.average,none.ratings.best],[{films:0,watched:0,uncertain:0},0,null,null]);
 const closed={DB:d1Standin(copy('stats-closed',"UPDATE personal_stage SET state='held' WHERE stage='A';"))};
 assert.deepEqual((({watched,ratings})=>[watched,ratings])((await stats(closed,SURVIVOR)).body),[{films:N,watched:null,uncertain:null},null],'unknown, never zero');
 assert.equal((await toWatch(closed,SURVIVOR)).status,503,'the count refuses as the filter does');
 const watch=(await toWatch(env,SURVIVOR)).body;
 const listed=ids((await walk(env,SURVIVOR,{status:'unmarked',programme:'1'})).films);
 assert.deepEqual([watch.count,watch.films.map(item=>item.filmId),watch.programme.state],[listed.length,listed.slice(0,3),'complete']);
 assert.equal(listed.length,2);
 const gap={DB:d1Standin(copy('stats-gap',`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis) VALUES ('run-1','X','c9',${NOW},${NOW+H},'C','T','title_year');`))};
 assert.equal((await toWatch(gap,SURVIVOR)).body.programme.state,'incomplete');
 assert.equal((await toWatch({DB:d1Standin(copy('stats-dark',"UPDATE published_epg_authority SET cutover='held';"))},SURVIVOR)).body.reason,'programme_unavailable');
 for(const read of [stats,toWatch]){
  assert.equal((await read(env,RET)).body.reason,'person_filmography_noncanonical');
  assert.equal((await read(env,'person:tmdb_actor/424242')).status,404);
 }
 const measured=counting(file);await stats(measured.env,SURVIVOR);
 assert.equal(measured.stats.written,0);assert.ok(measured.seen.statements.length<=30,'bounded: '+measured.seen.statements.length);
}

// ---- predictions through the existing scoped reader: current, stale, none, unreadable ----
{
 const prediction=version=>({predictedRating:4,probability4Plus:0.7,confidence:'high',tasteProfileVersion:version});
 const known={[F[56]]:{state:'present',versionId:'v1',prediction:prediction(2)},[F[55]]:{state:'present',versionId:'v2',prediction:prediction(1)},[F[54]]:{state:'conflict'}};
 const viewFacts=async wanted=>({route:'film_id',token:'t',films:Object.fromEntries(wanted.map(film=>[film,known[film]||{state:'absent'}]))});
 const provider={coverage:'canonical',ready:true,revision:'r1',deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};provider.observe=async()=>provider;
 const reader=recovery=>createPredictionViewRead({facadeFor:()=>({route:async()=>({route:'film_id',token:'t'}),viewFacts}),recoveryFor:async()=>recovery});
 const freshnessOf=async()=>({indexed:item=>item.prediction.tasteProfileVersion===2});
 const marks=async(recovery=provider)=>(await list(env,SURVIVOR,{limit:'4'},{predictions:async films=>filmPredictionMarks(env,films,{scope:await reader(recovery).select(env),freshnessOf})})).body.films.map(film=>film.prediction);
 const served=await marks();
 assert.deepEqual(served.map(item=>item.state),['current','stale','unavailable','none']);
 assert.deepEqual(served[1],{state:'stale',predictedRating:4,probability4Plus:0.7,confidence:'high'},'a stale value is shown and says it is stale');
 assert.ok((await marks({coverage:'legacy'})).every(item=>item.state==='unavailable'),'an unproven currency is never presented as current or stale');
 assert.equal(await filmPredictionMarks(env,[{filmId:F[0],genres:[]}],{scope:null,freshnessOf}),null);
 // An answer that names another Film is not this Film's prediction, whatever it says.
 for(const state of ['present','absent'])for(const [filmId,expected] of [[F[0],state==='present'?'current':'none'],[F[1],'unavailable']]){
  const scope={read:async keys=>({byKey:Object.fromEntries(keys.map(key=>[key,{state,filmId,entry:{prediction:prediction(2)}}]))}),recovery:async()=>provider,still:async()=>{}};
  assert.equal((await filmPredictionMarks(env,[{filmId:F[0],genres:[]}],{scope,freshnessOf})).get(F[0]).state,expected,state+' '+filmId);
 }
}

// ---- genre, «Особо жду», «Начатые», forecast and the sorted orders: over the whole filmography, before the page is cut ----
{
 const world=copy('filters',/CREATE TABLE film_anticipation[\s\S]*?STRICT;/.exec(fs.readFileSync('migrations/0095_film_anticipation.sql','utf8'))[0]+"\nUPDATE started_authority SET mode='d1',generation=1 WHERE id=1;"
  +"INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_1002',1,NULL,NULL,1),('tmdb_1045',1,NULL,NULL,1),('tmdb_1003',0,NULL,NULL,1);"
  +`INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES (${q(F[1])},'${AT}','${AT.slice(0,10)}'),(${q(F[44])},'${AT}','${AT.slice(0,10)}');`
  +`UPDATE film_metadata SET genres_json='["Комедия"]' WHERE film_id IN (${q(F[5])},${q(F[33])},${q(F[57])});`);
 const env={DB:d1Standin(world)};
 assert.deepEqual(ids((await walk(env,SURVIVOR,{anticipated:'1',limit:'1'})).films),[F[44],F[1]]);
 assert.deepEqual(ids((await walk(env,SURVIVOR,{started:'1'})).films),[F[45],F[2]]);
 // The genre is matched as on /films, in both directions of the year order and page by page.
 assert.deepEqual(ids((await walk(env,SURVIVOR,{genre:'комедия',limit:'1'})).films),[F[33],F[5],F[57]]);
 assert.deepEqual(ids((await walk(env,SURVIVOR,{genre:'Комедия',order:'old',limit:'2'})).films),[F[5],F[33],F[57]]);
 // ADR 0311: a removed Film is in no filmography page.
 exec(world,`DROP VIEW film_removed; CREATE VIEW film_removed AS SELECT ${q(F[33])} AS film_id;`);
 assert.deepEqual(ids((await walk(env,SURVIVOR,{genre:'Комедия',limit:'1'})).films),[F[5],F[57]]);
 exec(world,'DROP VIEW film_removed; CREATE VIEW film_removed AS SELECT NULL AS film_id WHERE 0');
 assert.deepEqual(ids((await walk(env,SURVIVOR,{genre:'Комедия',role:'actor'})).films),[F[33],F[57]]);
 assert.deepEqual((await list(env,SURVIVOR,{genre:'Вестерн'})).body.films,[]);
 // My rating: rated films high to low, then everything unrated or unknown, newest first; no film is lost or repeated.
 const rated=(await walk(env,SURVIVOR,{order:'rating',limit:'7'})).films;
 assert.deepEqual(ids(rated).slice(0,4),[F[51],F[52],F[56],F[55]]);
 assert.equal(new Set(ids(rated)).size,N);
 // By title: the display title, else the original one; a Film with neither is last. Pages keep the one order.
 const named=(await walk(env,SURVIVOR,{order:'title',limit:'9'})).films;
 assert.deepEqual([named.length,new Set(ids(named)).size,ids(named).slice(0,3),ids(named).at(-2),ids(named).at(-1)],[N,N,[F[0],F[1],F[10]],F[56],F[9]]);
 // A cursor belongs to its filters and order.
 const first=(await list(env,SURVIVOR,{order:'title',limit:'2'})).body.next;
 for(const other of [{order:'rating'},{order:'title',genre:'Комедия'},{}])assert.equal((await list(env,SURVIVOR,{...other,cursor:first})).body.reason,'person_cursor_invalid',JSON.stringify(other));
 // Forecast: the shown number of the whole filmography; an unproven one is left out and said, nothing proven refuses.
 const ratings=known=>async wanted=>({ratings:new Map(wanted.filter(film=>known[film]).map(film=>[film,known[film]])),unknown:new Set(wanted.filter(film=>film===F[7]&&known.doubt))});
 const got=await list(env,SURVIVOR,{min_prediction:'4'},{predictionRatings:ratings({[F[3]]:4,[F[8]]:3.9,[F[50]]:4.6})});
 assert.deepEqual([ids(got.body.films),got.body.predictions],[[F[50],F[3]],undefined]);
 assert.equal((await list(env,SURVIVOR,{min_prediction:'4'},{predictionRatings:ratings({doubt:true,[F[3]]:4})})).body.predictions,'incomplete');
 for(const deps of [{},{predictionRatings:async()=>null},{predictionRatings:async()=>{throw new Error('x');}},{predictionRatings:async wanted=>({ratings:new Map(),unknown:new Set(wanted)})}])
  assert.deepEqual([(await list(env,SURVIVOR,{min_prediction:'4'},deps)).status,(await list(env,SURVIVOR,{min_prediction:'4'},deps)).body.reason],[503,'prediction_unavailable']);
 // An unreadable authority refuses, never empties.
 for(const [params,from,reason] of [[{anticipated:'1'},'FROM film_anticipation','anticipation_unavailable'],[{started:'1'},'FROM started_mark','started_unavailable'],[{order:'rating'},'personal_stage','personal_stage_unreadable']]){
  const answer=await list(broken(world,from),SURVIVOR,params);
  assert.equal(answer.status,503,reason);
  if(params.order!=='rating')assert.equal(answer.body.reason,reason);
 }
 for(const bad of [{order:'x'},{anticipated:'2'},{started:'x'},{min_prediction:'2'},{genre:'!!!'}])assert.equal((await list(env,SURVIVOR,bad)).status,400,JSON.stringify(bad));
 // Nothing is written and the statement count does not grow with the page.
 const measured=counting(world);await list(measured.env,SURVIVOR,{order:'title',genre:'Комедия',anticipated:'1'});
 assert.equal(measured.stats.written,0);
 const scope={readFilms:async wanted=>({[wanted[0]]:{state:'present',fingerprintState:'current',prediction:{predictedRating:4}},[wanted[1]]:{state:'absent'},[wanted[2]]:{state:'conflict'}}),still:async()=>{}};
 const proven=await filmPredictionRatings([F[0],F[1],F[2]],{scope});
 assert.deepEqual([[...proven.ratings],[...proven.unknown]],[[[F[0],4]],[F[2]]]);
 assert.equal(await filmPredictionRatings([F[0]],{scope:null}),null);
}

// ---- the shared facts module used as sets and counts (the Person list) ----
{
 const column=sql=>rows(file,sql).map(row=>row.film_id).sort();
 assert.deepEqual(column(Facts.WATCHED_FILM_IDS_SQL),[50,51,52,55].map(n=>F[n]));
 assert.deepEqual(column(Facts.WATCHLIST_FILM_IDS_SQL),[F[10],F[50]]);
 assert.deepEqual(column(Facts.JSON_FILM_IDS_SQL.replace('?',q(JSON.stringify([F[1],F[1]])))),[F[1]]);
 const programme=await Facts.readProgrammeSet(env,{nowMs:NOW});
 assert.deepEqual([programme.state,[...programme.filmIds].sort()],['complete',[F[40],F[41]]]);
 const tight=await Facts.readProgrammeSet(env,{nowMs:NOW,rowMax:1});
 assert.deepEqual([tight.state,tight.reason,tight.filmIds.length],['unavailable','window_truncated',0],'above the row cap there is no set, never a cut one');
 const early=await Facts.readProgrammeSet({DB:d1Standin(copy('early','UPDATE published_epg_generation SET discovery_replayed_at=NULL;'))},{nowMs:NOW});
 assert.deepEqual([early.state,early.reason,[...early.filmIds].sort()],['incomplete','replay_not_complete',[F[40],F[41]]]);
 assert.deepEqual([(await Facts.readProgrammeSet(env,{nowMs:NOW,budgetLimit:5})).state,(await Facts.readProgrammeSet({},{nowMs:NOW})).state],['unavailable','unavailable']);
 assert.equal((await Facts.readProgrammeMarks(env,Array.from({length:51},(_,n)=>id(n)),{nowMs:NOW})).state,'unavailable');
}

// ---- the document status: only a proven identity changes it, every failed read is the 200 shell; the read is bounded ----
{
 const url=new URL('https://x.test/person/x?a=1'),status=(world,person)=>personDocumentStatus(world,seg(person),url),shell={status:200,location:null},ABSENT='person:tmdb_actor/424242';
 assert.deepEqual(await status(env,ABSENT),{status:404,location:null});
 const legacy={DB:d1Standin(copy('doc-legacy',"UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;"))},held={DB:d1Standin(copy('doc-held',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;"))};
 for(const world of [{},legacy,held,broken(file,'person_redirect'),broken(file,'person_record')])for(const person of [ABSENT,SOURCE])assert.deepEqual(await status(world,person),shell,'unknown is never absence or a redirect');
 // Its cost for each outcome: [statements, sequential round trips].
 // The addresses (AIR-1317): the TMDB number decides and the name after it is free; every other form is sent to `/person/<number>`, which the page names.
 for(const person of ['190','190-any-name'])assert.deepEqual(await status(env,person),shell,person);
 for(const person of [SURVIVOR,SOURCE,'tmdb:190'])assert.deepEqual(await status(env,person),{status:302,location:'/person/190?a=1'},person);
 for(const person of ['424242','nobody-at-all'])assert.deepEqual(await status(env,person),{status:404,location:null},person);
 assert.equal((await detail(env,'190-any-name')).body.person.path.split('-')[0],'/person/190');
 assert.equal((await detail(env,'190')).body.verdict,'found','a number is an address, not a retired id');
 for(const [person,code,expected] of [['190',200,DOCUMENT.found],[SOURCE,302,DOCUMENT.redirected],[ABSENT,404,DOCUMENT.absent]]){
  const measured=counting(file),trips=rounds(file);
  assert.equal((await status(measured.env,person)).status,code);await status(trips.env,person);
  assert.deepEqual([measured.seen.statements.length,trips.seen.rounds],expected,String(code));
  assert.equal(measured.stats.written,0);
  assert.equal(measured.seen.statements.some(statement=>/(FROM|JOIN) (film_person_credit|personal_|film_metadata|person_dimension)/.test(statement)),false);
 }
 const page=rounds(file),header=rounds(file);
 assert.equal((await list(page.env,SURVIVOR)).status,200);assert.equal((await detail(header.env,SURVIVOR)).status,200);
 assert.deepEqual([header.seen.rounds,page.seen.rounds],[11,18],'sequential round trips of the detail and of a filmography page');
}

// ---- the built Worker: dispatch, statuses, HEAD, methods; at the legacy prediction route the marks stay `unavailable` ----
{
 const worker=(await import(pathToFileURL(workerBundle().index))).default;
 const store={get:async()=>null,head:async()=>null,list:async()=>({objects:[],truncated:false})};
 const world={...env,IPTV_DATA:store,BUCKET:store,R2:store};
 const ask=(path,method='GET')=>worker.fetch(new Request('https://x.test'+path,{method}),world,{waitUntil(){}});
 const base='/api/catalog/person/'+seg(SURVIVOR);
 const page=await ask(base),body=await page.json();Shape.detail(body);
 assert.deepEqual([page.status,page.headers.get('cache-control'),body.verdict,body.person.counters.films],[200,'no-store','found',N]);
 const films=await ask(base+'/filmography?limit=3&role=actor'),filmBody=await films.json();Shape.filmography(filmBody);
 assert.deepEqual([films.status,filmBody.films.length,filmBody.films[0].prediction.state],[200,3,'unavailable']);
 assert.equal((await ask(base+'/filmography?role=x')).status,400);
 assert.equal((await ask('/api/catalog/person/person%3Atmdb_actor%2F424242')).status,404);
 for(const [suffix,check] of [['/stats',Shape.stats],['/to-watch',Shape.toWatch]]){const answer=await ask(base+suffix),read=await answer.json();check(read);assert.deepEqual([answer.status,answer.headers.get('cache-control')],[200,'no-store'],suffix);assert.equal((await ask(base+suffix,'HEAD')).status,200);}
 const head=await ask(base,'HEAD');assert.deepEqual([head.status,await head.text()],[200,'']);
 const doc=await ask('/person/'+seg(SOURCE)+'?role=actor&order=old');
 assert.deepEqual([doc.status,doc.headers.get('location'),doc.headers.get('cache-control')],[302,'/person/190?role=actor&order=old','no-store']);
 const shell=await (await ask('/')).text(),missing=await ask('/person/person%3Atmdb_actor%2F424242');
 assert.deepEqual([missing.status,await missing.text()===shell],[404,true],'a proven absence is a 404 of the same shell');
 for(const path of ['190','700','700-some-name','bad%zz'])assert.equal((await ask('/person/'+path)).status,200,path);
 assert.deepEqual([(await ask('/person/'+seg(BARE))).headers.get('location'),(await ask('/api/catalog/person/700')).status],['/person/700',200]);
 assert.equal((await ask('/person/'+seg(SOURCE),'HEAD')).status,302);
}

// ---- the page walks this Person's covering credit index; no statement writes; nothing reads the search index ----
{
 const query=personFilmsByYearSql({role:'actor',filters:[{sql:Facts.watchedFilmSql('f.id')},{sql:Facts.watchlistFilmSql('f.id')},{sql:Facts.filmInJsonSql('f.id'),params:['[]']}],after:{year:1990,filmId:F[1]},limit:25});
 const plan=(await d1Standin(file).prepare('EXPLAIN QUERY PLAN '+query.sql).bind(SURVIVOR,...query.params).all()).results.map(row=>row.detail).join('\n');
 assert.match(plan,/SEARCH film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person \(person_id=\?\)/);
 assert.doesNotMatch(plan,/SCAN (film_person_credit_record|film_metadata|m|personal_fact|x|watchlist_film|w|film_redirect|r)\b/);
 assert.equal(stats.written,0);
 assert.ok(seen.statements.every(statement=>/^\s*(SELECT|WITH)/i.test(statement)));
 assert.equal(seen.statements.some(statement=>/person_search_/.test(statement)),false);
// ---- the /films card facts (AIR-1035): the same facts, keyed by the ids of one search page ----
{
 const ask=async(env,list,deps={})=>filmCardFacts(env,new URLSearchParams(list.map(value=>['id',value])),{nowMs:NOW,...deps});
 const {env,stats}=counting(file);
 const answer=await ask(env,[F[50],F[51],F[41],F[40],F[1]]);
 assert.deepEqual([answer.status,answer.body.contract,answer.body.verdict,answer.body.programme.state],[200,'film-cards/1','found','complete']);
 const by=new Map(answer.body.films.map(film=>[film.filmId,film]));
 assert.deepEqual([by.get(F[50]).watched.mark,by.get(F[50]).watchlist,by.get(F[51]).rating,by.get(F[40]).programme,by.get(F[41]).programme],['watched',true,{state:'rated',value:4.5},'archive','soon']);
 const unknown=(await ask(env,['film:tmdb:absent'])).body.films[0];
 assert.deepEqual([unknown.watched.mark,unknown.directors,unknown.prediction.state,unknown.programme],['unmarked',[],'unavailable',null]);
 const row=(await list(env,SURVIVOR,{limit:50})).body.films.find(film=>film.filmId===F[50]);
 for(const [key,value] of Object.entries(by.get(F[50])))assert.deepEqual(value,row[key],'the same fact as on the Person page: '+key);
 for(const bad of [[],['tmdb_1'],Array.from({length:51},(_,n)=>id(n))])assert.equal((await ask(env,bad)).status,400,String(bad.length));
 const unread=await ask(broken(file,'FROM watchlist_film'),[F[50]]);
 assert.deepEqual([unread.status,unread.body.films[0].watchlist,unread.body.films[0].watched.mark],[200,null,'watched'],'one unread fact does not break the others');
}
 assert.equal(sha(fs.readFileSync(file)),before,'the reads left the database byte for byte unchanged');
}
// AIR-1030: the two row reads seek the page's Films, never scan the credit, record or claim tables.
for(const mark of [/CROSS JOIN person_record_external_id e ON e.record_id/,/AS first FROM film_person_credit_record c /,/GROUP BY film_id,scheme HAVING COUNT/]){
 const text=seen.statements.find(statement=>mark.test(statement));assert.ok(text,String(mark));
 const plan=(await d1Standin(file).prepare('EXPLAIN QUERY PLAN '+text).all()).results.map(row=>row.detail).join('\n');
 assert.doesNotMatch(plan,/SCAN (c|r|film_person_credit_record|person_record|film_external_id)\b/,plan);
}
// ---- production countries travel with the card lists (ADR 0244 amendment); without the table or a row nothing is added ----
{
 const world=copy('countries','CREATE TABLE IF NOT EXISTS film_production_country (film_id TEXT,country_code TEXT,position INTEGER,PRIMARY KEY (film_id,country_code));'
  +`INSERT INTO film_production_country VALUES (${q(F[50])},'US',1),(${q(F[50])},'FR',0);`);
 const env={DB:d1Standin(world)};
 const card=(await filmCardFacts(env,new URLSearchParams([['id',F[50]],['id',F[51]]]),{nowMs:NOW})).body.films;
 assert.deepEqual(card.map(film=>film.countries),[['FR','US'],undefined]);
 const row=(await list(env,SURVIVOR,{limit:50})).body.films.find(film=>film.filmId===F[50]);
 assert.deepEqual(row.countries,['FR','US']);
 assert.deepEqual([row.runtime,card[0].runtime],[100,100],'the duration of the same metadata row');
 assert.deepEqual((await guideFilmCards(env,[F[50]])).films[F[50]].metadata.countries,['FR','US']);
}

// ---- the Person's characters travel with their filmography rows; a stranger's, and a Film without any, add nothing ----
{
 const probe=d1Standin(file),record=(await probe.prepare('SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id LIMIT 1').bind(SURVIVOR).all()).results[0].record_id;
 const world=copy('characters','CREATE TABLE IF NOT EXISTS film_character (film_id TEXT,record_id TEXT,position INTEGER,character_name TEXT,voice INTEGER,PRIMARY KEY (film_id,record_id,position));'
  +`INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,obtained,source,observed_at) VALUES (${q(record)},${q(SURVIVOR)},'tmdb_person','777001',1,0,'bridge','tmdb','${AT}');`
  +`INSERT INTO film_character VALUES (${q(F[50])},'person:tmdb_actor/777001',0,'Ellen',0),(${q(F[50])},'person:tmdb_actor/777001',1,NULL,1),(${q(F[50])},'person:tmdb_actor/777002',0,'Stranger',0);`);
 const films=(await list({DB:d1Standin(world)},SURVIVOR,{limit:50})).body.films,row=films.find(film=>film.filmId===F[50]);
 assert.ok(row.roles.includes('actor'));
 assert.deepEqual(row.characters,[{name:'Ellen',voice:false},{name:null,voice:true}]);
 assert.ok(films.every(film=>film===row||film.characters===undefined));
}

// ---- the card composition of «Программа» (AIR-1042, ADR 0284 decision 3) ----
{
 const world=copy('guide',"UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;"
  +"INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_1050',1,NULL,NULL,1);"
  +`UPDATE film_metadata SET synopsis='Story' WHERE film_id=${q(F[50])};`);
 const env={DB:d1Standin(world)};
 const scope=(route)=>({read:async(keys,moodFacet)=>({byKey:Object.fromEntries(keys.map(key=>{const filmId=F[Number(key.slice(5))-1000];
   const fingerprint={plotMechanics:['heist']};
   return [key,filmId===F[50]?{state:'absent',filmId,fingerprintState:'current',entry:{fingerprint,moodFacet:moodFacet?.()}}:{state:'absent',filmId,fingerprintState:filmId===F[51]?'unknown':'none',entry:null}];
  }))}),recovery:async()=>null,still:async()=>{},route});
 const presentation={moodFacet:()=>({moodIds:['dark'],mapping:[]}),moodGroups:()=>[['dark']]};
 const predictions=async films=>filmPredictionMarks(env,films,{scope:scope(),freshnessOf:async()=>null,presentation});
 const cards=async(list,deps={},at=env)=>guideFilmCards(at,list,deps);

 for(const bad of [[],null,['tmdb_1'],['film:'],Array.from({length:GUIDE_CARDS_MAX+1},(_,n)=>id(n))])assert.deepEqual(await cards(bad),{ok:false,reason:'invalid_film'});

 const answer=await cards([F[50],F[51],F[1],F[58],F[50],'film:r/gone','film:tmdb:999999'],{predictions});
 assert.equal(answer.ok,true);
 assert.deepEqual(Object.keys(answer.films),[F[50],F[51],F[1],F[58],'film:r/gone','film:tmdb:999999']);
 const full=answer.films[F[50]];
 assert.deepEqual(full.metadata,{state:'present',originalTitle:'Original 50',year:2020,runtime:100,genres:['Drama'],synopsis:'Story',poster:'https://image.tmdb.org/t/p/w342/50.jpg'});
 assert.deepEqual([full.personal.state,full.personal.watched.mark,full.watchlist.state],['present','watched','present']);
 assert.deepEqual(full.started,{state:'present',id:'tmdb_1050'});
 assert.deepEqual([full.prediction.state,full.prediction.mark.state],['absent','none']);
 assert.deepEqual(full.presentation,{state:'present',moodIds:['dark'],moodGroups:[['dark']],plotMechanics:['heist']});
 assert.equal(full.title.state,'absent','title_missing invents no title');
 assert.deepEqual([full.credits.state,full.credits.actors.length,full.credits.directors],['present',1,[]]);
 assert.equal(answer.films[F[51]].presentation.state,'unavailable','an unproved fingerprint is not "none"');
 const director=answer.films[F[1]];
 assert.deepEqual([director.credits.directors.map(person=>person.name),director.credits.directors[0].holder],[['Клинт Иствуд'],SURVIVOR]);
 assert.deepEqual([director.watchlist.state,director.personal.state,director.links],['absent','absent',{state:'present',letterboxdLid:null,tmdbId:'1001'}]);
 assert.deepEqual(director.started,{state:'absent',id:'tmdb_1001'});
 assert.equal(answer.films[F[58]].metadata.state,'present','the original title alone is stored metadata');
 assert.equal(answer.films['film:r/gone'].filmId,F[0],'a redirect answers the survivor under the requested id');
 assert.deepEqual(answer.films['film:tmdb:999999'],{state:'unavailable',reason:'film_absent'});
 assert.ok(!('programme' in full)&&!('shows' in full),'no show data');

 // No prediction dependency: typed unavailable, never "no prediction".
 const plain=(await cards([F[50]])).films[F[50]];
 assert.deepEqual([plain.prediction.state,plain.presentation.state],['unavailable','unavailable']);

 // Each failed read marks its own section and nothing else.
 const one=async(from,to)=>(await cards([F[50]],{predictions},broken(world,from,to))).films[F[50]];
 assert.equal((await one('FROM watchlist_film WHERE film_id IN','FROM no_such_table WHERE film_id IN')).watchlist.state,'unavailable');
 assert.equal((await one('ROW_NUMBER() OVER (PARTITION BY film_id','NO_SUCH() OVER (PARTITION BY film_id')).credits.state,'unavailable');
 assert.equal((await one('HAVING COUNT(*)=1','HAVING NO_SUCH()')).links.state,'unavailable');
 assert.equal((await one('FROM started_mark','FROM no_such_table')).started.state,'unavailable');
 assert.deepEqual((await cards([F[50]],{},broken(world,'m.synopsis','m.no_such_column'))).films[F[50]],{state:'unavailable',reason:'film_read_unavailable'});
 const closed={DB:d1Standin(copy('guide-closed',"UPDATE personal_stage SET state='held' WHERE stage='A';"))};
 const unread=(await cards([F[1]],{},closed)).films[F[1]];
 assert.deepEqual([unread.personal.state,unread.watchlist.state,unread.started.state],['unavailable','absent','unavailable'],'the started marks of this copy are still served by R2');
 const legacy={DB:d1Standin(copy('guide-legacy',"UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;"))};
 assert.equal((await cards([F[1]],{},legacy)).films[F[1]].credits.state,'unavailable');

 // The Film/Person marker: held, or moved while the cards are read, answers nothing about any Film.
 const refused={state:'unavailable',reason:'film_read_unavailable'};
 const heldWorld={DB:d1Standin(copy('guide-held',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;"))};
 assert.deepEqual((await cards([F[50],'film:tmdb:999999'],{},heldWorld)).films,{[F[50]]:refused,'film:tmdb:999999':refused});
 const flip="UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;";
 const moving=during('guide-marker-moved',/FROM watchlist_film WHERE film_id IN/,flip);
 assert.deepEqual((await cards([F[50]],{},moving.env)).films[F[50]],refused);assert.ok(moving.fired());
 // Closing fences: a moved fact or Person authority takes only its own sections.
 const staged=during('guide-facts-moved',/FROM watchlist_film WHERE film_id IN/,`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',4,4,'${AT}');`);
 const personal=(await cards([F[50]],{},staged.env)).films[F[50]];
 assert.deepEqual([staged.fired(),personal.personal.state,personal.watchlist.state,personal.metadata.state],[true,'unavailable','present','present']);
 const flipped=during('guide-person-moved',/FROM watchlist_film WHERE film_id IN/,"UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1;");
 const moved=(await cards([F[1]],{},flipped.env)).films[F[1]];
 assert.deepEqual([flipped.fired(),moved.credits.state,moved.metadata.state],[true,'unavailable','present']);
 // A director credit without a usable name beside named actors is unknown, not "no director".
 const unnamedDirector={DB:d1Standin(copy('guide-unnamed',credit(BARE,BARE,F[50],'director')))};
 const partly=(await cards([F[50]],{},unnamedDirector)).films[F[50]].credits;
 assert.deepEqual([partly.state,partly.directors,partly.roles],['present',[],{directors:'unavailable',actors:'present'}]);
 // A mark under a conflicting claim of the Film is not "not started".
 const doubted={DB:d1Standin(copy('guide-doubted',"UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('zZ9',1,NULL,NULL,1);"+`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(F[2])},'letterboxd','zZ9',1,1);`))};
 assert.deepEqual((await cards([F[2]],{},doubted)).films[F[2]].started,{state:'unavailable',id:null});
 // Redirect loops and chains past the depth are refused per card.
 const hop=(from,to)=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:${from}','film:${to}','${AT}');`;
 const looped={DB:d1Standin(world,{rewrite:text=>text.replace('SELECT from_id,to_film_id FROM film_redirect','WITH film_redirect(from_id,to_film_id) AS (VALUES ('+[['film:a','film:b'],['film:b','film:a'],...Array.from({length:10},(_,n)=>['film:d'+n,'film:d'+(n+1)])].map(([x,y])=>`'${x}','${y}'`).join('),(')+')) SELECT from_id,to_film_id FROM film_redirect').replace("SELECT from_id FROM film_redirect WHERE","SELECT from_id FROM (SELECT 'film:d8' AS from_id) WHERE")})};
 const chains=(await cards(['film:a','film:d0'],{},looped)).films;
 assert.deepEqual([chains['film:a'].reason,chains['film:d0'].reason],['redirect_cycle','redirect_too_deep']);

 // Set-wise: the statement count does not grow with the number of ids, and nothing is written.
 const cost=async list=>{const measured=counting(world);await cards(list,{},measured.env);assert.equal(measured.stats.written,0);return measured.seen.statements.length;};
 // AIR-1317: the addresses add one statement, and at most two more on a page with a Person without a number or a Latin original; never one per card or Person.
 assert.equal(await cost(F.slice(0,GUIDE_CARDS_MAX)),await cost(F.slice(0,5)));
 assert.ok(await cost(F.slice(0,GUIDE_CARDS_MAX))-await cost([F[0]])<=2);
}

// Through the real alias projection: a stored Latin alias is found under a Russian original, an unverified value is not.
{
 const source=projectAliases({aliases:[{value:'Хью Джекман',kind:'name',type:'name',recordId:'person:tmdb_1'},{value:'Hugh Jackman',kind:'name',type:'name',recordId:'person:letterboxd_1'}],facts:[],preferred:{value:'Хью Джекман'}});
 assert.equal(latinNameOf('Хью Джекман',source.items??source),'Hugh Jackman');
 const unverified=projectAliases({aliases:[],facts:[{value:'Wrong Name',recordId:'person:x',source:'ai'}],preferred:{value:'Имя'}});
 assert.equal(latinNameOf('Имя',unverified.items??unverified),null);
}

// ---- AIR-1317: every link of the site is the canonical address from the start (src/person-path.js) ----
{
 // Parity: the set-wise reader answers, for every Person, exactly what the Person page answers for one; numbers, Cyrillic originals and slugs included.
 const links=copy('links');
 const CYR='person:tmdb_actor/601',SLUG='person:actor/jane-doe',DIGITS='person:actor/1917-man',SPELLED='person:tmdb_actor/602';
 for(const [person,names] of [[CYR,['Хью Джекман','Hugh Jackman']],[SLUG,['Jane Doe']],[DIGITS,['Man']],[SPELLED,['Zoë O’Brien']]])await seedPerson(links,person,names);
 const people=[...rows(links,'SELECT DISTINCT person_id FROM person_record').map(row=>row.person_id)];
 const measured=counting(links),paths=await personPaths(measured.env,people);
 assert.equal(paths.size,people.length);
 const reads=measured.seen.statements.filter(sql=>!/pragma_table_info/.test(sql));
 assert.ok(reads.length<=3,'at most three statements (and the cached schema probe), never one per Person: '+reads.length);
 assert.equal(measured.stats.written,0);
 for(const person of people){
  const {body}=await detail({DB:d1Standin(links)},person);
  assert.equal(paths.get(person),body.person.path,person);
 }
 assert.deepEqual([SURVIVOR,CYR,SLUG,DIGITS,SPELLED,BARE].map(id=>paths.get(id)),['/person/190-clint-eastwood','/person/601-hugh-jackman','/person/jane-doe','/person/'+seg(DIGITS),'/person/602-zoe-obrien','/person/700']);
 // The Latin name is chosen from a cut of the evidence in one pass: the same choice as the page's full projection, for every shape that can decide it.
 const alias=(person,value,type,source)=>exec(links,"INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ("+[person,person,'name',value,source,type,AT].map(q).join(',')+")");
 const cases=[
  [611,[['Zed Zulu','aka'],['Abe Aka','aka'],['Yuri Credit','credit'],['Xavier Credit','credit']],'xavier-credit'],
  [612,[['Zed Zulu','aka'],['Abe Aka','aka'],['伊万','aka'],['Пётр','aka']],'abe-aka'],
  [613,[['Bob Alias','credit']],'aaron-owner'],
  [614,[['Anna Shadowed','credit','z'],['Bob Seen','credit','z']],'bob-seen'],
  [615,[['ANNA  Case','aka','a'],['Anna Case','credit','z'],['Bob Case','credit','z']],'bob-case'],
  [616,[['伊万','aka'],['Пётр','credit']],''],
  [617,[['Émile Zed','aka'],['Zoran','aka']],'zoran'],
 ];
 for(const [number,names] of cases){
  const person='person:tmdb_actor/'+number;
  await seedPerson(links,person,['Имя '+number]);
  for(const [value,type,source] of names)alias(person,value,type,source??'tmdb');
 }
 exec(links,"INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,attempts,next_action,updated_at) VALUES ('person:tmdb_actor/613','localization','reviewed','owner','Aaron Owner','owner',0,'keep',"+q(AT)+")");
 exec(links,"INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('person:tmdb_actor/614','imdb','Anna Shadowed','1','{}','r1',"+q('2026-01-01T00:00:00.000Z')+","+q(AT)+")");
 const chosen=cases.map(([number])=>'person:tmdb_actor/'+number),spelled=await personPaths({DB:d1Standin(links)},chosen);
 for(const [at,[number,,slug]] of cases.entries()){
  const {body}=await detail({DB:d1Standin(links)},chosen[at]);
  assert.equal(spelled.get(chosen[at]),body.person.path,'the same choice as the page: '+number);
  assert.equal(body.person.path,'/person/'+number+(slug?'-'+slug:''),'case '+number);
 }
 // The stored name (ADR 0334) answers for the original name: the same addresses with a current row for every Person, and no alias read for it.
 {
  const everyone=rows(links,'SELECT DISTINCT person_id FROM person_record').map(row=>row.person_id),derived=await personPaths({DB:d1Standin(links)},everyone);
  const original=person=>{const [row]=rows(links,'SELECT '+PERSON_ORIGINAL_SQL(q(person))+' AS original');const first=row.original&&JSON.parse(row.original);return first?originalName([{kind:'name',value:first[0],type:first[1],recordId:first[2]}]):null;};
  const store=(person,value,version=1)=>exec(links,"INSERT OR REPLACE INTO person_display_name (person_id,preferred_name,original_name,name_status,conflicts_json,rules_version) VALUES ("+q(person)+",NULL,"+(value===null?'NULL':q(value))+",'missing','[]',"+version+")");
  const schema=fs.readFileSync('migrations/0126_person_display_name.sql','utf8');
  exec(links,schema.slice(schema.indexOf('CREATE TABLE person_display_name'),schema.indexOf('UPDATE schema_contract')));
  for(const person of everyone)store(person,original(person));
  const stored=counting(links);
  assert.deepEqual([...await personPaths(stored.env,everyone)].sort(),[...derived].sort(),'stored and derived original names give the same addresses');
  assert.equal(stored.stats.written,0);
  store(CYR,'Stored Marker');
  assert.equal((await personPaths({DB:d1Standin(links)},[CYR,SLUG])).get(CYR),'/person/601-stored-marker','a current row is what the address is built from');
  store(CYR,'Stored Marker',2);
  assert.equal((await personPaths({DB:d1Standin(links)},[CYR,SLUG])).get(CYR),derived.get(CYR),'a row of another rules version is ignored');
  exec(links,'DELETE FROM person_display_name');
 }
 // The joined shape of the holder rule answers what `holderSql` answers, also for a number two Persons hold and one only a claim carries.
 {
  const claim=(record,value)=>exec(links,"INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) SELECT record_id,person_id,'tmdb_person',"+q(value)+",1,0,'tmdb','credit',"+q(AT)+" FROM person_record WHERE record_id="+q(record));
  // The schema refuses a second native holder in canonical mode; the rule's answer for it is still compared, so the guard is dropped in this copy.
  await seedPerson(links,'person:tmdb_actor/801',['Split One']);await seedPerson(links,'person:actor/split-two',['Split Two']);
  exec(links,'DROP TRIGGER person_record_native_claimed_insert');
  const [person]=rows(links,"SELECT * FROM person WHERE id='person:actor/split-two'"),fields=Object.keys(person);
  exec(links,'INSERT INTO person ('+fields.join(',')+') VALUES ('+fields.map(name=>name==='id'?q('person:tmdb_director/801'):name==='role_id'?q('director:801'):person[name]===null?'NULL':q(String(person[name]))).join(',')+')');
  const [member]=rows(links,"SELECT * FROM person_record WHERE record_id='person:actor/split-two'"),columns=Object.keys(member);
  exec(links,'INSERT INTO person_record ('+columns.join(',')+') VALUES ('+columns.map(name=>name==='record_id'?q('person:tmdb_director/801'):member[name]===null?'NULL':q(String(member[name]))).join(',')+')');
  claim(SLUG,'802');claim(DIGITS,'802');claim(SPELLED,'803');claim(SLUG,'601');
  const ids=JSON.stringify(rows(links,'SELECT DISTINCT person_id FROM person_record').map(row=>row.person_id));
  const bound=sql=>sql.replaceAll('json_each(?)','json_each('+q(ids)+')');
  for(const sql of [PERSON_NUMBERS_SQL,PERSON_STORED_NUMBERS_SQL]){
   const answered=rows(links,'SELECT x.person_id,x.value,x.holder,'+holderSql('x')+" AS expected FROM (SELECT y.*,'tmdb_person' AS scheme FROM ("+bound(sql)+') y) x');
   assert.deepEqual(answered.filter(row=>row.holder!==row.expected),[]);
   const of=value=>answered.filter(row=>String(row.value)===value).map(row=>row.holder);
   assert.deepEqual([...of('801'),...of('802')],[null,null,null,null],'two holders are no holder');
   assert.ok(of('803').includes(SPELLED)&&of('601').every(holder=>holder===CYR),'a claim holds a number no record carries; a record beats a claim');
  }
 }
 // D1 refuses a LIKE or GLOB pattern over 50 bytes (error 7500); the local SQLite has no such limit, so the SQL of the reader is checked as text.
 const statements=[PERSON_NUMBERS_SQL,PERSON_STORED_NUMBERS_SQL,PERSON_RECORDS_SQL,PERSON_LATIN_SQL,...filmPersonPathSpecs('film:x').map(spec=>spec[0])];
 const patterns=statements.flatMap(sql=>[...sql.matchAll(/\b(?:GLOB|LIKE)\s+'((?:[^']|'')*)'/g)].map(match=>match[1]));
 assert.equal(patterns.length,statements.join(' ').match(/\b(?:GLOB|LIKE)\b/g).length,'every pattern of the reader is a literal this check sees');
 assert.deepEqual(patterns.filter(pattern=>Buffer.byteLength(pattern)>50),[]);
 // A failed read is no reason to refuse an answer: no paths, and the page builds its own address.
 const warn=console.warn;console.warn=()=>{};
 try{assert.equal((await personPaths(broken(file,'person_record'),people)).size,0);}finally{console.warn=warn;}
 // The surfaces of this route module.
 const named='/person/190-clint-eastwood';
 const listed=(await list(env,SURVIVOR,{limit:'3',order:'old'})).body.films;
 assert.deepEqual(listed.map(film=>film.directorPaths),listed.map(film=>film.directorIds.map(()=>named)));
 const facts=await filmCardFacts(env,new URLSearchParams([['id',F[1]]]),{nowMs:NOW});
 assert.deepEqual(facts.body.films[0].directorPaths,[named]);
 const events=[{stuckItems:[{kind:'film',id:F[1]},{kind:'person',id:SURVIVOR,parts:['name']}]},{type:'other'}];
 await addStuckPersonPaths(env,events);
 assert.deepEqual(events[0].stuckItems,[{kind:'film',id:F[1]},{kind:'person',id:SURVIVOR,parts:['name'],path:named}],'a stuck Person of an Event links to its page');
 const card=(await guideFilmCards(env,[F[35]])).films[F[35]];
 assert.deepEqual(card.credits.directors.map(person=>person.path),[named]);
 assert.ok(card.credits.actors.every(person=>person.path===named));
}
console.log('person-page-route: PASS');
