// AIR-837 (ADR 0246 node I2, decisions 5 and 7): the CLIENT consumer predicates over the typed Personal entry
// (`personal` on the enrichment item, attached by the enrichment view after the Stage A flip). Absent field is today's
// legacy payload and every predicate keeps its exact legacy behaviour (proven side by side below); a present typed entry
// is the one authority — complete-empty / explicit false / explicit none are first-watch candidates, rated and
// false+rating are consumed («Пересмотр»/rewatch), partial/conflict/unavailable and malformed entries are in NEITHER
// bucket (no watched inference, no unknown-as-new, no fallback to the legacy fields, which belong to the other authority).
import {scoped} from '../scripts/bundle-scope.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const now=Date.UTC(2026,5,15,10,0,0),hour=3600000;
const app=fs.readFileSync('public/app.js','utf8');
const nodes={'#finds':{hidden:true},'#finds-cards':{innerHTML:''},'#finds-caption':{textContent:''}};
const ui=vm.createContext({Date,Intl,Set,Map,console,setTimeout,clearTimeout,document:{querySelector:selector=>nodes[selector]||null,querySelectorAll:()=>[]}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),ui);
vm.runInContext(app.replace(/init\(\);\s*$/,''),ui);
vm.runInContext(`viewClock=${now}`,ui);
ui.now=now;
const run=(expression,input)=>{ui.input=input;return vm.runInContext(expression,ui);};
const setEnrichment=map=>run(`enrichment={films:${JSON.stringify(map)}}`);
const setViewing=value=>run(`state.viewing='${value}'`);
const show=(startOffsetHours,channel='Один',length=2)=>({channelId:channel,channel,start:now+startOffsetHours*hour,end:now+(startOffsetHours+length)*hour,status:startOffsetHours>0?'future':startOffsetHours+length>0?'on_air':'archive'});
const film=(id,tmdb,title,extra={})=>({id,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,original:title,year:2020,runtime:100,genres:['Драма'],poster:null,url:null,directors:[],actors:[],shows:[show(-10)],availableNow:true,nextStart:null,availableUntil:null,prediction:{predictedRating:4.2,probability4Plus:.8,confidence:'high',matchSignals:[],mainRisk:null,moodIds:['dark']},fingerprint:{plotMechanics:['heist'],moodIds:['dark'],execution:{}},...extra});
const typed=(watched,rating,coverageState,extraFlags={})=>{
 const coverage=coverageState==='complete'?{state:'complete'}:{state:coverageState,reason:'fixture'};
 const consumed=watched===true||rating.state==='known';
 return {watched,rating,coverage,consumed,firstWatchCandidate:coverageState==='complete'&&!consumed,history:{state:'partial',reason:'history_migration_pending'},...extraFlags};
};
const KNOWN={unknown:{state:'unknown'},none:{state:'none'},known4:{state:'known',value:4},known35:{state:'known',value:3.5}};
const completeEmpty=()=>typed('unknown',KNOWN.unknown,'complete');
const completeFalse=()=>typed(false,KNOWN.none,'complete');
const completeRatedFalse=()=>typed(false,KNOWN.known35,'complete');
const completeWatched=()=>typed(true,KNOWN.none,'complete');
const MALFORMED={watched:null,rating:{state:'bogus'},coverage:{state:'complete'}};

// ---- Main viewing filter: eligible() over typed and legacy payloads ----
{
 const cases=[
  // [personal, legacyEntryExtra, new?, rewatch?]
  [completeEmpty(),{actualRating:4},true,false,'typed complete-empty is new; the legacy rating beside it is the other authority and is ignored'],
  [completeFalse(),{},true,false,'explicit false + none: a candidate, reported as false'],
  [completeRatedFalse(),{actualRating:null},false,true,'false + known rating: consumed, both facts kept'],
  [completeWatched(),{},false,true,'verified watched=true is consumed'],
  [typed('unknown',KNOWN.known4,'partial'),{},false,false,'partial is in neither bucket even with a known rating'],
  [typed(true,KNOWN.none,'conflict'),{},false,false,'conflict is in neither bucket'],
  [typed('unknown',KNOWN.unknown,'unavailable'),{actualRating:4},false,false,'unavailable is in neither bucket; no legacy fallback'],
  [MALFORMED,{actualRating:4},false,false,'a malformed typed entry fails closed — neither bucket, no legacy fallback'],
  [typed('unknown',KNOWN.unknown,'complete',{consumed:true,firstWatchCandidate:false}),{},true,false,'payload flags are re-derived from the facts, never trusted'],
  [null,{actualRating:4},false,true,'legacy payload unchanged: a rating is пересмотр'],
  [null,{actualRating:null,watched:true},true,false,'legacy payload unchanged: watched alone is ignored by the viewing filter today'],
  [null,{},true,false,'legacy payload unchanged: no rating is new'],
 ];
 for(const [personal,extra,expectNew,expectRewatch,label] of cases){
  const entry={...extra,...(personal===null?{}:{personal})};
  setEnrichment({main1:entry});
  run('ratingsLoaded=true');
  const target=film('main1',1,'Главная');
  setViewing('new');assert.equal(run('eligible(input)',target),expectNew,label+' (new)');
  setViewing('rewatch');assert.equal(run('eligible(input)',target),expectRewatch,label+' (rewatch)');
  setViewing('any');assert.equal(run('eligible(input)',target),true,label+' (any)');
 }
 // legacy total gate: without loaded ratings a legacy viewing filter matches nothing (typed reads arrive only with the loaded view)
 setEnrichment({main1:{actualRating:4}});
 run('ratingsLoaded=false');
 setViewing('rewatch');assert.equal(run('eligible(input)',film('main1',1,'Главная')),false,'legacy ratings gate unchanged');
 setViewing('any');
}

// ---- NEW badge: catalogIsDiscoveryNew (catalogOnly stays the caller's preserved term) ----
{
 const badgeFilm=extra=>film('badge1',2,'Бейдж',{catalogOnly:true,...extra});
 setEnrichment({badge1:{personal:completeEmpty()}});
 run('ratingsLoaded=true');
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({watchedUnknown:true})),true,'typed complete-empty is NEW even beside a legacy unknown flag: one authority');
 assert.match(run('catalogBadge(input)',badgeFilm({})),/NEW/,'catalogOnly + typed new keeps the badge');
 setEnrichment({badge1:{personal:completeRatedFalse()}});
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({})),false,'a consumed film is never NEW');
 setEnrichment({badge1:{personal:typed('unknown',KNOWN.unknown,'partial')}});
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({})),false,'no unknown-as-new');
 setEnrichment({badge1:{personal:MALFORMED,actualRating:null}});
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({})),false,'malformed typed entry: no badge');
 setEnrichment({badge1:{}});
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({watchedUnknown:true})),false,'legacy gate unchanged');
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({})),true,'legacy empty is NEW as today');
 setEnrichment({badge1:{actualRating:4}});
 assert.equal(run('catalogIsDiscoveryNew(input)',badgeFilm({})),false,'legacy rated is not NEW as today');
 setEnrichment({badge1:{personal:completeEmpty()}});
 const notCatalog=film('badge1',2,'Бейдж',{catalogOnly:false});
 assert.equal(run('catalogBadge(input)',notCatalog),'','catalogOnly is preserved: no badge outside the catalog');
 assert.match(run('catalogBadge(input)',badgeFilm({})),/NEW/,'catalogOnly + typed new keeps the badge');
}

// ---- Finds client: findsEligible ----
{
 const target=()=>film('tmdb_9',9,'Находка');
 setEnrichment({tmdb_9:{personal:completeEmpty(),actualRating:4}});
 assert.equal(run('findsEligible(input,now)',target()),true,'typed candidate passes the Personal term; the legacy rating beside it is ignored');
 setEnrichment({tmdb_9:{personal:completeRatedFalse()}});
 assert.equal(run('findsEligible(input,now)',target()),false,'a consumed film is never offered');
 setEnrichment({tmdb_9:{personal:typed('unknown',KNOWN.unknown,'partial')}});
 assert.equal(run('findsEligible(input,now)',target()),false,'an unproved read is not offered as reliably new');
 setEnrichment({tmdb_9:{personal:MALFORMED}});
 assert.equal(run('findsEligible(input,now)',target()),false,'a malformed typed entry is not offered');
 setEnrichment({tmdb_9:{actualRating:4}});
 assert.equal(run('findsEligible(input,now)',target()),false,'legacy rule unchanged: a known rating excludes');
 setEnrichment({tmdb_9:{actualRating:null}});
 assert.equal(run('findsEligible(input,now)',target()),true,'legacy rule unchanged: no rating and a strong prediction is offered');
}

// ---- Similar: similarRewatch ----
{
 const cases=[
  [{personal:completeWatched()},true,'typed watched=true is a rewatch'],
  [{personal:completeRatedFalse()},true,'typed false+rating is a rewatch (both facts kept)'],
  [{personal:completeEmpty()},false,'typed candidate is not a rewatch'],
  [{personal:typed('unknown',KNOWN.known4,'partial')},false,'partial coverage asserts no rewatch'],
  [{personal:MALFORMED,actualRating:5},false,'malformed typed entry: no badge, no legacy fallback'],
  [{watched:true},true,'legacy watched=true unchanged'],
  [{watched:false,actualRating:4},true,'legacy false+rating unchanged'],
  [{watched:null},false,'legacy unknown stays not-a-rewatch'],
  [null,false,'no item, no rewatch'],
 ];
 for(const [item,expected,label] of cases)assert.equal(run('similarRewatch(input)',item),expected,label);
}

console.log('Personal consumers client (AIR-837): viewing filter, NEW badge, Finds client and Similar predicates passed');
