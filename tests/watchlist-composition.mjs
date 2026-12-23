// ADR 0186 decision 6 and owner decision O3 (AIR-569): the pure read-time composition of the Watchlist document. Contract cases: T5 (immediate join only with a trusted identity and a stored
// confirmed show row), T6 (1-for-1 membership), T28 (a removal is membership-only), trusted TMDB collisions, and that no stored slot is never turned into an empty-availability fact.
import assert from 'node:assert/strict';
import {composeWatchlist} from '../src/domain/watchlist-composition.js';

const member=(i,extra={})=>({lid:'lb'+i,title:'Film '+i,year:2000+i,url:'https://letterboxd.com/film/f'+i+'/',...extra});
const snapshot=(films,extra={})=>({version:7,snapshotId:'snap-7',lastSuccessAt:'2026-11-21T10:00:00.000Z',stale:false,films,...extra});
const show=(start,extra={})=>({channel:'Ch',start,end:start+7200000,...extra});
const stored=(i,extra={})=>({id:'lb'+i,title:'Film '+i,tmdbId:1000+i,shows:[show(1000*i)],...extra});
const generation=(ids,extra={})=>({watchlist:{updatedAt:'2026-11-21T05:00:00.000Z',films:ids.map(i=>stored(i))},programme:{films:ids.map(i=>stored(i)),catalogFilms:[],...extra}});

// 1. the same members in the snapshot order: stored records (with their shows) are kept, the order is the snapshot's
{
 const out=composeWatchlist({snapshot:snapshot([member(2),member(1),member(3)]),generation:generation([1,2,3])});
 assert.deepEqual(out.doc.films.map(film=>film.id),['lb2','lb1','lb3']);
 assert.deepEqual(out.doc.films.map(film=>film.shows.length),[1,1,1]);
 assert.deepEqual(out.doc.snapshot,{version:7,snapshotId:'snap-7',lastSuccessAt:'2026-11-21T10:00:00.000Z',stale:false});
 assert.deepEqual(out.doc.removed,[]);assert.deepEqual([out.joined,out.unknown],[[],[]]);
 assert.equal(out.doc.updatedAt,'2026-11-21T05:00:00.000Z','the generation clock is the generation\'s: composition invents no time');
 assert.ok(Number.isFinite(Date.parse(out.doc.updatedAt))&&out.doc.films.every(film=>film.id&&film.title),'the composed document is a valid Watchlist document for the readers');
}

// 2. T6: 1-for-1 replacement. The length is equal, the membership is not.
{
 const out=composeWatchlist({snapshot:snapshot([member(1),member(9),member(3)]),generation:generation([1,2,3])});
 assert.equal(out.doc.films.length,3);
 assert.deepEqual(out.doc.films.map(film=>film.id),['lb1','lb9','lb3']);
 assert.deepEqual(out.doc.removed.map(film=>film.id),['lb2']);
}

// 3. T5: a new film joins with its shows IMMEDIATELY only when trusted AND a stored confirmed show row exists
{
 const gen=generation([1],{catalogFilms:[{id:'tmdb_555',tmdbId:555,shows:[show(5000)]},{id:'tmdb_556',tmdbId:556,shows:[]}]});
 const members=[member(1),member(5),member(6),member(7),member(8)];
 const out=composeWatchlist({snapshot:snapshot(members),generation:gen,identityByLid:{lb5:555,lb6:556,lb7:null}});
 const byId=Object.fromEntries(out.doc.films.map(film=>[film.id,film]));
 assert.equal(byId.lb5.shows.length,1,'trusted identity with a stored confirmed show row: visible with its shows now');
 assert.equal(byId.lb5.tmdbId,555);assert.equal(byId.lb5.scheduleKnown,undefined);
 assert.deepEqual(byId.lb6.shows,[],'trusted identity but no stored slot: visible without shows');
 assert.equal(byId.lb6.scheduleKnown,false,'an unknown schedule, not an empty-availability fact');
 assert.equal('availableUntil' in byId.lb6,false,'no availability is invented for a film that was never scanned');
 assert.deepEqual(byId.lb7.shows,[],'an untrusted identity never joins');
 assert.deepEqual(byId.lb8.shows,[]);
 assert.deepEqual(out.joined,['lb5']);assert.deepEqual(out.unknown.sort(),['lb6','lb7','lb8']);
 assert.equal(byId.lb1.shows.length,1,'a stored film is untouched');
 // the stored show rows are copies: a later mutation by a reader cannot reach the generation
 byId.lb5.shows[0].channel='X';assert.equal(gen.programme.catalogFilms[0].shows[0].channel,'Ch');
 // an unconfirmed show (no usable start or end) is not a stored confirmed slot
 const bad=composeWatchlist({snapshot:snapshot([member(5)]),generation:generation([],{catalogFilms:[{id:'c',tmdbId:555,shows:[{channel:'Ch'}]}]}),identityByLid:{lb5:555}});
 assert.deepEqual(bad.doc.films[0].shows,[]);
}

// 4. trusted TMDB collisions: one TMDB id claimed by two Letterboxd ids trusts neither
{
 const gen=generation([],{catalogFilms:[{id:'c',tmdbId:555,shows:[show(5000)]}]});
 const out=composeWatchlist({snapshot:snapshot([member(5),member(6)]),generation:gen,identityByLid:new Map([['lb5',555],['lb6',555]])});
 assert.deepEqual(out.doc.films.map(film=>film.shows.length),[0,0]);assert.deepEqual(out.joined,[]);
 // a stored film that already owns the id collides with a new claimant too
 const owned=composeWatchlist({snapshot:snapshot([member(1),member(5)]),generation:{watchlist:{updatedAt:null,films:[stored(1,{tmdbId:555})]},programme:{films:[],catalogFilms:[{id:'c',tmdbId:555,shows:[show(5000)]}]}},identityByLid:{lb5:555}});
 assert.deepEqual(owned.doc.films[1].shows,[]);
 // a single claimant is trusted
 const single=composeWatchlist({snapshot:snapshot([member(5)]),generation:gen,identityByLid:{lb5:555}});
 assert.equal(single.doc.films[0].shows.length,1);
}

// 5. T28: a removal is membership-only. The film, its show rows and its facts stay; nothing is inferred.
{
 const gen=generation([1,2,3]);gen.watchlist.films[1].rating=4.5;
 const out=composeWatchlist({snapshot:snapshot([member(1),member(3)]),generation:gen});
 assert.deepEqual(out.doc.films.map(film=>film.id),['lb1','lb3']);
 const [gone]=out.doc.removed;
 assert.equal(gone.id,'lb2');assert.equal(gone.catalogOnly,true,'it takes the catalog-only presentation');
 assert.equal(gone.shows.length,1,'its known show rows stay');assert.equal(gone.rating,4.5,'its rating stays');
 for(const inferred of ['watched','removedBecause','reason','explainedBy'])assert.equal(inferred in gone,false,'no '+inferred+' is inferred from a removal');
 assert.equal(gen.watchlist.films[1].catalogOnly,undefined,'the generation itself is not changed (composition is a read, never a write)');
 // T29: a complete scan that removes most of the list is composed like any other (no threshold)
 const most=composeWatchlist({snapshot:snapshot([member(1)]),generation:generation(Array.from({length:50},(_,i)=>i+1))});
 assert.equal(most.doc.films.length,1);assert.equal(most.doc.removed.length,49);
}

// 6. no generation yet: a snapshot still reads, as unknown schedules
{
 const out=composeWatchlist({snapshot:snapshot([member(1),member(2)]),generation:{}});
 assert.deepEqual(out.doc.films.map(film=>film.id),['lb1','lb2']);assert.deepEqual(out.unknown,['lb1','lb2']);assert.equal(out.doc.updatedAt,null);
 assert.equal(composeWatchlist({snapshot:snapshot([]),generation:generation([1])}).doc.films.length,0,'an empty snapshot is an empty membership, not a fallback');
}

// 7. the stale flag is carried as given
{
 const out=composeWatchlist({snapshot:snapshot([member(1)],{stale:true}),generation:generation([1])});
 assert.equal(out.doc.snapshot.stale,true);
}
// AIR-697 Outbreak case: a sealed placeholder (no TMDB id, no show) is upgraded at read time by a trusted sole-owner identity; id, title, url and membership are kept, the show joins, no duplicate.
{
 const placeholder={id:'lb1',title:'Film 1',url:'https://letterboxd.com/film/f1/',shows:[],scheduleKnown:false};
 const gen={watchlist:{updatedAt:'x',films:[placeholder]},programme:{films:[],catalogFilms:[{id:'tmdb_1001',tmdbId:1001,shows:[show(5)]}]}};
 const out=composeWatchlist({snapshot:snapshot([member(1)]),generation:gen,identityByLid:new Map([['lb1',1001]])});
 assert.equal(out.doc.films.length,1);
 assert.deepEqual([out.doc.films[0].id,out.doc.films[0].tmdbId,out.doc.films[0].shows.length,'scheduleKnown' in out.doc.films[0]],['lb1',1001,1,false]);
 assert.deepEqual(out.joined,['lb1']);
 const noShow=composeWatchlist({snapshot:snapshot([member(1)]),generation:{watchlist:gen.watchlist,programme:{films:[],catalogFilms:[]}},identityByLid:new Map([['lb1',1001]])});
 assert.deepEqual([noShow.joined,noShow.unknown],[[],['lb1']],'a no-show upgrade is unknown, not joined');assert.equal(noShow.doc.films[0].tmdbId,1001);assert.equal(noShow.doc.films[0].scheduleKnown,false,'unknown availability is not an empty fact');
 const rich=composeWatchlist({snapshot:snapshot([member(1)]),generation:gen,identityByLid:new Map([['lb1',1001]]),enrichmentByLid:new Map([['lb1',{tmdbId:1001,title:'Canon',synopsis:'S',poster:'/p.jpg',genres:['Drama'],shows:[show(9)],scheduleKnown:true}]])});
 assert.deepEqual([rich.doc.films[0].synopsis,rich.doc.films[0].poster,rich.doc.films[0].genres,rich.doc.films[0].title,rich.doc.films[0].id],['S','/p.jpg',['Drama'],'Film 1','lb1'],'canonical metadata enriches, own id and title win');
 assert.equal(rich.doc.films[0].shows[0].start,5,'availability comes only from the stored show rows, never from the metadata record');
 const invalid=composeWatchlist({snapshot:snapshot([member(1)]),generation:{watchlist:{updatedAt:'x',films:[{...placeholder,shows:[{channel:'x'}]}]},programme:gen.programme},identityByLid:new Map([['lb1',1001]])});
 assert.equal(invalid.doc.films[0].tmdbId,1001,'a non-empty invalid show row does not suppress the upgrade');
 const unverified=composeWatchlist({snapshot:snapshot([member(1)]),generation:gen});
 assert.deepEqual(unverified.doc.films[0],placeholder,'without a trusted identity the placeholder is returned unchanged');
 const collision=composeWatchlist({snapshot:snapshot([member(1),member(2)]),generation:{watchlist:{updatedAt:'x',films:[placeholder,stored(2,{tmdbId:1001})]},programme:gen.programme},identityByLid:new Map([['lb1',1001]])});
 assert.deepEqual(collision.doc.films[0],placeholder,'a collision never upgrades');
 const own=composeWatchlist({snapshot:snapshot([member(1)]),generation:generation([1]),identityByLid:new Map([['lb1',9999]])});
 assert.equal(own.doc.films[0].tmdbId,1001,'a stored identity is never overridden');
}
// AIR-697 review 2: real-shaped placeholders. Null and empty sealed fields are filled from the canonical record, known sealed facts win, no sealed availability leaks, the typed movie link is emitted, and a new member has the same shape.
{
 const hollow={id:'lb1',title:'Film 1',url:'u',poster:null,original:'',runtime:null,genres:[],directors:[],actors:[],tmdbLink:{status:'unresolved'},shows:[],scheduleKnown:false,availableUntil:'2020-01-01T00:00:00.000Z',epgLastAiring:1,showsProgrammeRunId:'old',hotEnteredAt:2};
 const record={tmdbId:1001,title:'Canon',original:'Orig',poster:'/p.jpg',runtime:99,genres:['Drama'],directors:[{id:'d',name:'D'}],actors:[{id:'a',name:'A'}],canonicalIdentity:'tmdb:1001',availableUntil:'x'};
 const args={snapshot:snapshot([member(1)]),identityByLid:new Map([['lb1',1001]]),enrichmentByLid:new Map([['lb1',record]])};
 const noSlot=composeWatchlist({...args,generation:{watchlist:{updatedAt:'x',films:[hollow]},programme:{films:[],catalogFilms:[]}}}).doc.films[0];
 assert.deepEqual([noSlot.poster,noSlot.original,noSlot.runtime,noSlot.genres,noSlot.directors.length,noSlot.actors.length,noSlot.title],['/p.jpg','Orig',99,['Drama'],1,1,'Film 1']);
 assert.deepEqual(noSlot.tmdbLink,{status:'resolved',link:{type:'movie',id:'1001'}});
 assert.deepEqual([noSlot.shows,noSlot.scheduleKnown,'availableUntil' in noSlot,'epgLastAiring' in noSlot,'showsProgrammeRunId' in noSlot,'hotEnteredAt' in noSlot],[[],false,false,false,false,false]);
 const fresh=composeWatchlist({...args,generation:{watchlist:{updatedAt:'x',films:[]},programme:{films:[],catalogFilms:[{id:'tmdb_1001',tmdbId:1001,shows:[show(7)]}]}}}).doc.films[0];
 assert.deepEqual([fresh.poster,fresh.tmdbLink.status,fresh.shows[0].start,fresh.id,fresh.title],['/p.jpg','resolved',7,'lb1','Film 1'],'a newly admitted member has the same shape as an upgraded placeholder');
 const known={...hollow,poster:'/own.jpg'};
 const keep=composeWatchlist({...args,generation:{watchlist:{updatedAt:'x',films:[known]},programme:{films:[],catalogFilms:[]}}}).doc.films[0];
 assert.equal(keep.poster,'/own.jpg','a known sealed fact wins');
}
// ADR 0262: a verified TV identity upgrades a placeholder without writing the TV number into tmdbId, and movie 90 does not collide with tv 90.
{
 const placeholder={id:'dsfS',title:'Chernobyl',url:'https://letterboxd.com/film/dsfs/',shows:[],scheduleKnown:false};
 const gen={watchlist:{updatedAt:'x',films:[placeholder]},programme:{films:[],catalogFilms:[{id:'tmdb_90',tmdbId:90,shows:[show(5)]}]}};
 const out=composeWatchlist({snapshot:snapshot([{lid:'dsfS',title:'Chernobyl',year:2019,url:placeholder.url}]),generation:gen,identityByLid:new Map([['dsfS',{scheme:'tmdb_tv',id:'61859'}]]),enrichmentByLid:new Map([['dsfS',{tmdbId:null,tmdbTv:'61859',poster:'/tv.jpg',canonicalIdentity:'tmdb_tv:61859'}]])});
 const film=out.doc.films[0];
 assert.deepEqual([film.id,film.tmdbId,film.tmdbTv,film.poster,film.tmdbLink,film.shows,film.scheduleKnown],['dsfS',null,'61859','/tv.jpg',{status:'resolved',link:{type:'tv',id:'61859'}},[],false]);
 assert.equal(out.unknown[0],'dsfS');
 const movieSameNumber=composeWatchlist({snapshot:snapshot([{lid:'dsfS',title:'Chernobyl',url:placeholder.url},{lid:'lb9',title:'Movie',url:'u'}]),generation:{watchlist:{updatedAt:'x',films:[placeholder]},programme:{films:[],catalogFilms:[]}},identityByLid:new Map([['dsfS',{scheme:'tmdb_tv',id:'90'}],['lb9',90]])});
 assert.equal(movieSameNumber.doc.films[0].tmdbTv,'90','tv 90 is not the movie 90 collision');
 assert.equal(movieSameNumber.doc.films[1].tmdbId,90);
}
console.log('watchlist-composition: ok');
