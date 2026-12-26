// AIR-721: GET /api/events shows the CURRENT display title of every structured film reference whose identity is proven, and keeps the stored text otherwise.
// The real Worker route (D1 event_record reader after AIR-797), the real catalog reader and the real canonical display-title resolver (src/canonical-read-model.js)
// over the real migration chain on the sqlite D1 stand-in. Offline: no production read.
import assert from 'node:assert/strict';
import {world,run,film,ownerEntry,manyFilms,eventsOf,seed,route,by,legacyKey,Reader,ReadModel,AT,LATER,PAST} from './event-film-titles-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const ids=body=>body.events.map(event=>event.id);
const canonical=async(file,filmId)=>{const answer=(await ReadModel.displayTitles({DB:d1Standin(file)},[filmId])).titles.get(filmId);return answer&&answer.value&&answer.tier!=='owner_conflict'?answer.value:null;};

{// 1. the real route, open authority: proven references get the current title; everything else keeps its stored text
 const file=world(),events=[...eventsOf(),{id:'ow',type:'watchlist',at:AT,outcome:'committed',status:'success',total:3,added:[{id:'tmdb_108',title:'Snap108'},{id:'tmdb_109',title:'Snap109'},{id:'tmdb_110',title:'Snap110'}],removed:[]}];
 const records=await seed(file,events),before=JSON.stringify([...records]);
 const r=route(file,records),{status,body}=await r.get();
 assert.equal(status,200);
 assert.equal(by(body,'st').film.title,'Эпидемия','the historical Started event of a Letterboxd-keyed Outbreak shows the localization');
 assert.equal(by(body,'st').film.id,'21io','the stored identity and link are kept');
 assert.equal(by(body,'st').film.tmdb,'6950');
 const wl=by(body,'wl');
 assert.deepEqual(wl.added.map(f=>f.title),['Эпидемия','Рецензированное','Автоматическое','No Ru'],'a Film outside the Watchlist is covered; reviewed and provisional both apply; no localization keeps the stored title');
 assert.deepEqual(wl.removed.map(f=>f.title),['Retired Snapshot','Conflict Snapshot','Redirect Snapshot','Unknown Snapshot'],'retired, conflicting, redirected and unknown identities keep the stored text');
 assert.equal(wl.removed[2].rating,3.5,'facts are untouched');assert.equal(wl.added[1].year,2000);
 assert.equal(wl.added[3].titleLabel,undefined,'a stored title is not labelled as an original fallback just because the current resolution is missing');
 const rt=by(body,'rt').details;
 assert.equal(rt.added[0].title,'Семь','a Ratings reference by Letterboxd id');assert.equal(rt.updated[0].title,'Эпидемия');assert.equal(rt.rated[0].title,'Эпидемия');
 assert.deepEqual(rt.resolved.map(f=>f.title),['Рецензированное','Resolved Conflict','Resolved Unknown'],'the historical Ratings group `resolved`: a proven film is named, a conflicting or unknown one keeps its text');
 assert.deepEqual(rt.resolved.map(f=>f.rating),[4.5,2,3],'ratings are facts and are untouched');assert.equal(rt.resolved[0].tmdb,'100','the link input is untouched');
 const pr=by(body,'pr').details;
 assert.equal(pr.success[0].title,'Рецензированное','Prediction details (filmId)');assert.equal(pr.failure[0].title,'Автоматическое');
 assert.equal(by(body,'fg').film.title,'Foreign','foreign sentinel: a stated movie id that disagrees with the spelling lends nothing');
 assert.equal(by(body,'fl').film.title,'Other Film','a Letterboxd id whose stated movie id disagrees with the owner keeps its text');
 assert.equal(by(body,'un').film.title,'Unknown');
 // the canonical display-title responsibility decides: an owner decision newer than a stale projection, competing owner values (no lower tier chosen), a revoked owner projection
 const ow=by(body,'ow').added;
 assert.equal(ow[0].title,'Владелец 108');assert.equal(ow[1].title,'Snap109');
 assert.equal(JSON.stringify([...records]),before,'the stored payload bytes are unchanged');
 assert.deepEqual(r.writes,[],'a read writes nothing');
}

{// 1b. owner evidence: the title is the canonical resolver's, never a second tier policy
 const file=world();
 const snaps=['Snap108','Snap109','Snap110','Snap104'];
 const events=[{id:'ow',type:'watchlist',at:AT,outcome:'committed',status:'success',total:4,added:['108','109','110','104'].map((n,i)=>({id:'tmdb_'+n,title:snaps[i]})),removed:[]}];
 const r=route(file,await seed(file,events)),shownOf=async()=>by((await r.get()).body,'ow').added.map(f=>f.title);
 let shown=await shownOf();
 assert.equal(shown[0],'Владелец 108','an owner decision newer than a stale dimension projection wins, as in the canonical Film read model');
 assert.equal(await canonical(file,'film:tmdb:108'),'Владелец 108');
 assert.equal(shown[1],'Snap109','two competing owner values: no value is chosen and no lower tier replaces them, the stored text stays');
 assert.equal(await canonical(file,'film:tmdb:109'),null,'the canonical resolver reports the conflict');
 assert.equal(shown[3],'Snap104','no localization at all');
 for(const [index,filmId] of [[0,'film:tmdb:108'],[1,'film:tmdb:109'],[2,'film:tmdb:110'],[3,'film:tmdb:104']])assert.equal(shown[index],(await canonical(file,filmId))??snaps[index],'Events and the canonical resolver agree on '+filmId);
 // an owner decision revoked later: no entry backs the stale owner projection any more; Events follows the resolver, not the stored dimension
 run(file,"DELETE FROM owner_review_entry WHERE source_key='k108'");
 shown=await shownOf();
 assert.equal(shown[0],(await canonical(file,'film:tmdb:108'))??'Snap108','after a revocation Events follows the resolver');
 assert.notEqual(shown[0],'Владелец 108');
 // a competing value withdrawn: the remaining owner value is shown; a new owner decision for a Film without a localization appears on the next read
 run(file,"DELETE FROM owner_review_entry WHERE source_key='k109b'");run(file,ownerEntry('k104','film:tmdb:104','Владелец 104'));
 shown=await shownOf();
 assert.equal(shown[1],'Владелец А');assert.equal(shown[3],'Владелец 104');
 assert.deepEqual(r.writes,[]);
}

{// 1e. AIR-1082: after the Stage C flip nothing copies ratings onto Events, so a removed film's rating is read from the stored facts
 const file=world(),fact=(filmId,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${filmId}','rating',${value},'${PAST}','letterboxd_diary','k-${filmId}','${'a'.repeat(64)}',1,'${PAST}');`;
 const events=[{id:'wr',type:'watchlist',at:AT,outcome:'committed',status:'success',total:1,added:[{id:'lid7',title:'Seven'}],removed:[{id:'lid7',title:'Seven'},{id:'21io',title:'Outcast',rating:2},{id:'nofact',title:'Unknown'}]}];
 run(file,fact('film:tmdb:107',4.5)+fact('film:tmdb:6950',5));
 const r=route(file,await seed(file,events),{facts:true}),read=async()=>by((await r.get()).body,'wr');
 assert.equal((await read()).removed[0].rating,undefined,'before the facts authority flip nothing is derived');
 run(file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${PAST}');`);
 const got=await read();
 assert.equal(got.removed[0].rating,4.5,'the stored fact rates the removed film');
 assert.equal(got.removed[1].rating,2,'a rating the Event stores is kept');
 assert.equal(got.removed[2].rating,undefined,'no fact, no rating');
 assert.equal(got.added[0].rating,undefined,'only removals are rated');
 assert.deepEqual(r.writes,[]);
}

{// 1d. AIR-951: a Ratings reference written before the Film had metadata stores no year and reads the Film's stored one; a stored year is kept
 const file=world();
 run(file,"DELETE FROM film_metadata WHERE film_id='film:tmdb:104';");
 run(file,`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:tmdb:104',1,2023,'[]','{}','${PAST}');`);
 const events=[{id:'ry',type:'ratings',at:AT,details:{added:[{id:'tmdb_104',title:null,year:null,tmdb:'104',rating:4}],updated:[{id:'tmdb_104',title:'Kept',year:1999}]}}];
 const r=route(file,await seed(file,events)),got=by((await r.get()).body,'ry').details;
 assert.equal(got.added[0].year,2023);
 assert.equal(got.updated[0].year,1999,'a stored year is a fact and is kept');
 assert.deepEqual(r.writes,[]);
}

{// 1c. a Ratings reference of a Film with no localization yet (a Diary admission before enrichment) reads its labelled original title, only while the stored title is blank
 const file=world();
 run(file,"UPDATE film SET original_title='Kandahar' WHERE id='film:tmdb:104';");
 const events=[{id:'rb',type:'ratings',at:AT,details:{added:[{id:'tmdb_104',title:null,tmdb:'104',rating:3}],updated:[{id:'tmdb_104',title:'Kept Snapshot'}]}}];
 const r=route(file,await seed(file,events)),details=async()=>by((await r.get()).body,'rb').details;
 let got=await details();
 assert.deepEqual([got.added[0].title,got.added[0].titleLabel],['Kandahar','original_title']);
 assert.deepEqual([got.updated[0].title,got.updated[0].titleLabel],['Kept Snapshot',undefined],'a stored title is kept and not labelled');
 run(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:104','localization','provisional','wikidata','v1','{"sources":["x"]}','Кандагар',NULL,'${PAST}');`);
 got=await details();
 assert.deepEqual([got.added[0].title,got.added[0].titleLabel],['Кандагар',undefined],'the current title replaces the fallback on the next read');
 assert.deepEqual(r.writes,[]);
}

{// 2. a later localization changes only the next read; the event list, ids and cursor are the same
 const file=world(),records=await seed(file,eventsOf()),r=route(file,records);
 const first=(await r.get()).body;
 assert.equal(by(first,'wl').added[3].title,'No Ru');
 run(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:104','localization','provisional','wikidata','v1','{"sources":["x"]}','Появилось позже',NULL,'${PAST}');`);
 const second=(await r.get()).body;
 assert.equal(by(second,'wl').added[3].title,'Появилось позже');
 assert.deepEqual(ids(second),ids(first));assert.equal(second.cursor,first.cursor);
 assert.deepEqual(r.writes,[]);
}

{// 3. a catalog that is not open, or a missing resolver bundle, keeps every stored title (no guess). No D1 binding is 503.
 const closed=world({open:false}),{body}=await route(closed,await seed(closed,eventsOf())).get();
 assert.equal(by(body,'st').film.title,'Outcast');assert.equal(by(body,'wl').added[1].title,'Old A');
 const file=world(),records=await seed(file,eventsOf());
 assert.equal(by((await route(file,records,{readModel:null}).get()).body,'st').film.title,'Outcast','without the canonical resolver nothing is guessed');
 const legacy=new Map();for(const event of eventsOf())legacy.set(legacyKey(AT,event.id),structuredClone(event));
 assert.equal((await route(file,legacy,{legacyOnly:true}).get()).status,503,'no D1 binding: GET is fail-closed, no R2 list');
}

{// 4. an unreadable catalog never fails the page
 const file=world(),records=await seed(file,eventsOf());
 const {status,body}=await route(file,records,{hook:sql=>{if(/film_external_id/.test(sql))throw new Error('catalog down');}}).get();
 assert.equal(status,200);assert.equal(by(body,'st').film.title,'Outcast');
}

{// 5. without event_authority d1 (no Events switch), GET is fail-closed even when R2 still holds items
 const file=world({publication:false}),legacy=new Map();
 for(const event of eventsOf())legacy.set(legacyKey(AT,event.id),structuredClone(event));
 const before=JSON.stringify([...legacy]),r=route(file,legacy),{status}=await r.get();
 assert.equal(status,503);
 assert.equal(JSON.stringify([...legacy]),before);assert.deepEqual(r.writes,[]);
}

{// 6. a D1 page: more than one page, a cursor and the catch-up read; ids and order equal the unlocalized baseline
 const build=async open=>{
  const file=world({open}),records=new Map(),events=[];
  for(let i=0;i<14;i++)events.push({id:'p'+i,type:'started',at:LATER,film:{id:i%2?'21io':'tmdb_100',title:'Snap p'+i,year:1995,...(i%2?{tmdb:'6950'}:{})}});
  for(let i=0;i<16;i++){const at=new Date(Date.parse(AT)-i*1000).toISOString();events.push({id:'l'+i,type:'watchlist',at,outcome:'committed',status:'success',total:2,added:[{id:'tmdb_101',title:'Snap l'+i}],removed:[{id:'tmdb_104',title:'Gone l'+i}]});}
  await seed(file,events,records);
  return {file,records};
 };
 const walk=async open=>{
  const {file,records}=await build(open),r=route(file,records),pages=[];
  let cursor=null;
  for(let n=0;n<6;n++){const {status,body}=await r.get(cursor?'?cursor='+encodeURIComponent(cursor):'');assert.equal(status,200);pages.push(body);cursor=body.cursor;if(!cursor)break;}
  const caught=(await r.get('?after=0')).body;
  return {pages,caught,writes:r.writes};
 };
 const localized=await walk(true),plain=await walk(false);
 assert.ok(localized.pages.length>=2,'the D1 feed spans several pages');
 assert.deepEqual(localized.pages.map(ids),plain.pages.map(ids),'ids and order are unchanged on every page');
 assert.equal(localized.pages.length,plain.pages.length,'the same Events fill the same number of pages');
 assert.deepEqual(ids(localized.caught),ids(plain.caught),'the catch-up read keeps its order');
 const all=localized.pages.flatMap(page=>page.events);
 assert.equal(new Set(all.map(e=>e.id)).size,all.length,'no duplicate event across pages');
 for(const event of all){
  if(event.type==='started'){assert.equal(event.film.title,event.film.id==='21io'?'Эпидемия':'Рецензированное',event.id);assert.match(event.film.filmId,/^film:/,event.id+': the response names the canonical Film');}
  else{assert.equal(event.added[0].title,'Автоматическое',event.id);assert.equal(event.removed[0].title,'Gone '+event.id.replace('l','l'),event.id+': no localization keeps the stored text');}
 }
 assert.deepEqual(localized.writes,[]);
}

{// 7. a large page: more than 400 structured references, repeats first, every distinct Film is named, order unchanged, statements grow with chunks and not with Films
 const build=async(n,open)=>{
  const file=world({open});manyFilms(file,n);
  const added=[];for(let i=0;i<405;i++)added.push({id:'tmdb_100',title:'Repeat '+i});
  for(let i=0;i<n;i++)added.push({id:'tmdb_'+(2000+i),title:'Snap '+(2000+i)});
  added.push({id:'tmdb_101',title:'After the flood'});
  return {file,records:await seed(file,[{id:'big',type:'watchlist',at:AT,outcome:'committed',status:'success',total:n,added,removed:[]}])};
 };
 const cost=async n=>{const {file,records}=await build(n,true),r=route(file,records),{status,body}=await r.get();assert.equal(status,200);return {body,statements:r.seen.length,writes:r.writes};};
 const small=await cost(80),large=await cost(480),baseline=await build(480,false),plain=(await route(baseline.file,baseline.records).get()).body;
 const added=by(large.body,'big').added;
 assert.equal(added.length,405+480+1);
 assert.ok(added.slice(0,405).every(f=>f.title==='Рецензированное'),'repeats are all named');
 assert.deepEqual(added.slice(405,885).map(f=>f.title),Array.from({length:480},(_,i)=>'Фильм '+(2000+i)),'no distinct Film is dropped after the repeats');
 assert.equal(added.at(-1).title,'Автоматическое');
 assert.deepEqual(added.map(f=>f.id),by(plain,'big').added.map(f=>f.id),'order and ids are unchanged');
 assert.deepEqual(large.writes,[]);
 const perChunk=(large.statements-small.statements)/(Math.ceil(482/Reader.EVENT_FILM_CHUNK)-Math.ceil(82/Reader.EVENT_FILM_CHUNK));
 console.log('statements for a page of 82 and of 482 distinct Films:',small.statements,large.statements,'(about '+perChunk.toFixed(1)+' per chunk of '+Reader.EVENT_FILM_CHUNK+')');
 assert.ok(perChunk<=24,'a bounded number of statements per chunk of Films: '+perChunk);
 assert.ok(large.statements<=small.statements+(Math.ceil(482/Reader.EVENT_FILM_CHUNK)-Math.ceil(82/Reader.EVENT_FILM_CHUNK))*24,'the reads scale with chunks, never with Films: '+large.statements);
}

{// 8. the reader: proof by claim, deduplication, no write, an injected resolver is required
 const file=world(),base=d1Standin(file),seen=[];
 const db={...base,prepare(sql){seen.push(sql);return base.prepare(sql);},batch:(...a)=>base.batch(...a)};
 const reader=list=>ReadModel.displayTitles({DB:db},list);
 const refs=[{scheme:'letterboxd',value:'21io',tmdb:'6950'},{scheme:'tmdb',value:'100'},{scheme:'tmdb',value:'101'},{scheme:'tmdb',value:'102'},{scheme:'tmdb',value:'103'},{scheme:'tmdb',value:'105'},{scheme:'tmdb',value:'nope'},{scheme:'letterboxd',value:'21io',tmdb:'998'},{scheme:'tmdb',value:'100'}];
 const out=await Reader.catalogEventFilmTitles({DB:db},refs,reader);
 assert.equal(out.get('tmdb:100:'),'Рецензированное');assert.equal(out.get('tmdb:101:'),'Автоматическое');
 for(const id of ['102','103','105'])assert.equal(out.has('tmdb:'+id+':'),false);
 assert.equal(out.get('letterboxd:21io:6950'),'Эпидемия');assert.equal(out.has('letterboxd:21io:998'),false,'a stated movie id that disagrees with the owner is refused');
 assert.equal(seen.some(sql=>/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)),false);
 await assert.rejects(Reader.catalogEventFilmTitles({DB:db},refs),error=>error.code==='canonical_read_invalid','the shared resolver is injected, never replaced');
 assert.equal((await Reader.catalogEventFilmTitles({DB:db},[],reader)).size,0);
}
{// a blank Started title shows the current original, labelled; a stored historical title is kept unlabelled, even when it equals that original
 const file=world();
 run(file,"UPDATE film SET original_title='Оригинал 104' WHERE id='film:tmdb:104'");
 const events=[
  {id:'blank',type:'started',at:AT,film:{id:'tmdb_104',title:null,year:2004,tmdb:'104'}},
  {id:'hist',type:'started',at:AT,film:{id:'tmdb_104',title:'Старое имя',year:2004,tmdb:'104'}},
  {id:'same',type:'started',at:AT,film:{id:'tmdb_104',title:'Оригинал 104',year:2004,tmdb:'104'}},
  {id:'clash',type:'started',at:AT,film:{id:'tmdb_109',title:null,year:2009,tmdb:'109'}},
  {id:'kept',type:'watchlist',at:AT,outcome:'committed',status:'success',total:1,added:[{id:'tmdb_104',title:'No Ru'}],removed:[]},
 ];
 const records=await seed(file,events),before=JSON.stringify([...records]);
 const {body}=await route(file,records).get();
 const blank=by(body,'blank').film,hist=by(body,'hist').film,same=by(body,'same').film,clash=by(body,'clash').film,kept=by(body,'kept').added[0];
 assert.equal(blank.title,'Оригинал 104');
 assert.equal(blank.titleLabel,'original_title');
 assert.equal(blank.titleState,undefined);
 assert.equal(hist.title,'Старое имя');
 assert.equal(hist.titleLabel,undefined);
 assert.equal(same.title,'Оригинал 104');
 assert.equal(same.titleLabel,undefined,'a stored string that equals the original is not thereby proved to be the fallback');
 assert.ok(clash.title==null,'a conflict does not invent a title');
 assert.equal(clash.titleState,'title_conflict');
 assert.equal(clash.titleLabel,undefined);
 assert.equal(kept.title,'No Ru');
 assert.equal(kept.titleLabel,undefined);
 assert.equal(JSON.stringify([...records]),before,'the stored payloads are unchanged');
}
console.log('event-film-titles ok');
{// A film_id prediction Event names the canonical film.id: its rows show the current title too, and a Film without one keeps the stored text.
 const file=world(),event={id:'fid',type:'enrichment',at:AT,details:{success:[{filmId:'film:tmdb:100',title:'Stored EN',rating:4}],failure:[{filmId:'film:tmdb:104',title:'Stored 104'}]}};
 const {body}=await route(file,await seed(file,[event])).get();
 assert.deepEqual([by(body,'fid').details.success[0].title,by(body,'fid').details.failure[0].title],['Рецензированное','Stored 104']);
 console.log('event film titles: canonical film.id rows ok');
}
