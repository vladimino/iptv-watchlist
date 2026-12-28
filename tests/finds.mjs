import {scoped} from '../scripts/bundle-scope.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

// Finds: strong catalog films outside the watchlist, read from GET /api/catalog/available and presented in a separate section.
const now=Date.UTC(2026,5,15,10,0,0),hour=3600000;
const html=fs.readFileSync('public/index.html','utf8'),css=fs.readFileSync('public/styles.css','utf8'),app=fs.readFileSync('public/app.js','utf8');
assert.match(html,/<section class="finds" id="finds" hidden aria-labelledby="finds-title">/);
assert.match(html,/id="finds-cards"/);
assert.match(html,/<h2 id="finds-title">Находки<\/h2>/);
assert.match(html,/NEW означает фильм вне твоего watchlist, а не новинку проката/);
assert(css.includes('.finds-badge{position:absolute;top:-6px;left:-6px'),'NEW badge sits at the top left of the poster');
assert(css.includes('.finds-card{position:relative;display:flex;flex-direction:column;min-width:0;border:1px solid #3f7a52;border-radius:12px;background:#1a2d21'),'finds card has its own soft green frame');
assert(css.includes('.finds{margin-top:28px;padding:18px;border:1px solid #3b6346'),'finds section is a separate container below the grid');
assert.match(css,/\.finds-cards\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(360px,1fr\)\);gap:12px\}/,'one find keeps a column: auto-fill does not collapse the empty tracks');
assert.doesNotMatch(css,/\.finds-cards\{[^}]*auto-fit/,'auto-fit is what stretched a single card to the section width');
assert.match(css,/\.finds-card\{[^}]*;width:100%;max-width:440px;justify-self:start\}/,'a lone 1fr track cannot grow one card past the two-column width');
assert.match(css,/@media\(max-width:760px\)\{\.finds\{padding:14px\}\.finds-cards\{grid-template-columns:1fr\}\.finds-card\{max-width:none\}/,'below 760px the card cap lifts and the column stays full width');
// DOM order: the watchlist grid and its empty state come first, the finds section follows them inside the results column.
const orderOf=marker=>{const at=html.indexOf(marker);assert(at>=0,marker);return at;};
assert(orderOf('id="shortlist"')<orderOf('id="movies"'),'shortlist stays above the grid');
assert(orderOf('id="movies"')<orderOf('id="empty"'),'the grid comes before its empty state');
assert(orderOf('id="empty"')<orderOf('id="finds"'),'the finds section follows the grid and its empty state');
assert(orderOf('id="finds"')<orderOf('class="status-footer"'),'the finds section stays inside the results column above the footer');
assert.match(html.slice(orderOf('id="finds"'),orderOf('class="status-footer"')),/<\/section>\s*<\/section>\s*<section id="film-screen"/,'the finds section is the last block of the results column (the film and events columns follow it in the workspace)');
assert.equal((app.match(/fetchUserRead\(catalogAvailableUrl\(\)/g)||[]).length,1,'the section reads the catalog route once, with the page filter query');
assert.equal((app.match(/fetchUserRead\(enrichmentViewUrl\(\)/g)||[]).length,1,'the view GET uses the same page filter query as Finds');
assert.match(app,/done\.push\(await loadEnrichment\(\{quiet\}\)\);\n\s+done\.push\(await loadCatalog\(\)\);/,'the catalog refreshes with the other live loaders, after the view (AIR-586: one large read at a time)');
assert.doesNotMatch(app,/finds-card[^`]*film-open/,'a find never opens the watchlist film route');

const nodes={'#finds':{hidden:true},'#finds-cards':{innerHTML:''},'#finds-caption':{textContent:''}};
const ui=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,console,setTimeout,clearTimeout,document:{querySelector:selector=>nodes[selector]||null,querySelectorAll:()=>[]}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),ui);
vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+app.replace(/init\(\);\s*$/,''),ui);
vm.runInContext(`viewClock=${now}`,ui);
ui.now=now;

const show=(startOffsetHours,channel='Один',length=2)=>({channelId:channel,channel,start:now+startOffsetHours*hour,end:now+(startOffsetHours+length)*hour,status:startOffsetHours>0?'future':startOffsetHours+length>0?'on_air':'archive'});
const film=(id,tmdb,title,rating,probability,confidence,shows,extra={})=>({id,filmId:'film:tmdb:'+tmdb,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,original:extra.original||title,year:extra.year||2020,runtime:extra.runtime??100,genres:extra.genres||['Драма'],poster:extra.poster||null,url:'https://www.themoviedb.org/movie/'+tmdb,directors:[],actors:[],shows,availableNow:true,nextStart:null,availableUntil:null,prediction:{predictedRating:rating,probability4Plus:probability,confidence,matchSignals:[],mainRisk:null,moodIds:extra.moods||['dark'],...(extra.prediction||{})},fingerprint:extra.fingerprint===null?null:{plotMechanics:extra.mechanics||['heist'],moodIds:extra.moods||['dark'],execution:{}}});
const run=(expression,input)=>{ui.input=input;return vm.runInContext(expression,ui);};
const ids=list=>Array.from(list).map(item=>item.id);

// Thresholds and unknown or stale predictions.
const strong=film('tmdb_1',1,'Сильный',4.2,.8,'high',[show(-10)]);
assert.equal(run('findsEligible(input,now)',strong),true);
assert.equal(run('findsEligible(input,now)',film('tmdb_2',2,'Слабый прогноз',3.9,.9,'high',[show(-10)])),false,'rating below 4.0');
assert.equal(run('findsEligible(input,now)',film('tmdb_3',3,'Слабый шанс',4.5,.69,'high',[show(-10)])),false,'probability below 0.70');
assert.equal(run('findsEligible(input,now)',film('tmdb_4',4,'Низкая уверенность',4.5,.9,'low',[show(-10)])),false,'low confidence');
assert.equal(run('findsEligible(input,now)',film('tmdb_5',5,'Без уверенности',4.5,.9,undefined,[show(-10)])),false,'unknown confidence is not shown');
assert.equal(run('findsEligible(input,now)',film('tmdb_6',6,'Устаревший',4.5,.9,'high',[show(-10)],{prediction:{stale:true}})),false,'stale prediction is not shown');
assert.equal(run('findsEligible(input,now)',{...strong,prediction:null}),false,'no prediction');
assert.equal(run('findsEligible(input,now)',film('tmdb_7',7,'Граница',4,.7,'medium',[show(-10)])),true,'4.0 and 0.70 are inclusive');
assert.match(app,/function catalogPageStrong\(/);
assert.match(app,/if\(!catalogPageStrong\(film\.prediction\)\)return false/);
assert.doesNotMatch(app.slice(app.indexOf('function findsEligible'),app.indexOf('function franchiseKey')),/findsStrong/,'Finds paint uses the GET model-confidence floor, not findsStrong');
{
 const coverage={mechanicsAsserted:0,mechanicsSupported:0,keyApplicable:0,keyConcrete:0,keySupported:0,keyUnknown:0,keyNotApplicable:0,genrePresent:0,genreSupported:0};
 const hash='ab'.repeat(32);
 const legacy={assessmentVersion:1,level:'low',status:'legacy',reasonCodes:['legacy_no_evidence'],coverage,fingerprintHash:hash};
 const admitted=film('tmdb_11134',11134,'Допущен GET',4.5,.8,'high',[show(-10)],{year:1985,genres:['боевик'],prediction:{confidenceAssessment:legacy,fingerprintHash:hash}});
 assert.equal(run('findsStrong(input.prediction)',admitted),false,'Similar still treats a legacy assessment as low');
 assert.equal(run('catalogPageStrong(input.prediction)',admitted),true,'the GET floor keeps the model high');
 assert.equal(run('findsEligible(input,now)',admitted),true,'a 200 catalog film with a legacy assessment still paints');
 const nulled=film('tmdb_31606',31606,'Assessment null',4.4,.75,'high',[show(-8)],{year:1990,genres:['Боевик'],prediction:{confidenceAssessment:null,fingerprintHash:hash}});
 assert.equal(run('findsStrong(input.prediction)',nulled),false,'a present null assessment is low for Similar');
 assert.equal(run('findsEligible(input,now)',nulled),true,'a present null assessment does not hide a GET film');
}

// Real shows inside the window only; the client re-derives them from start and end with its own clock.
assert.equal(run('findsEligible(input,now)',film('tmdb_8',8,'Истёк',4.5,.9,'high',[show(-72)])),false,'a start exactly 72 hours ago has expired');
assert.equal(run('findsEligible(input,now)',film('tmdb_9',9,'Ещё доступен',4.5,.9,'high',[show(-71)])),true);
assert.equal(run('findsEligible(input,now)',film('tmdb_10',10,'Слишком далеко',4.5,.9,'high',[show(24)])),false,'a start exactly 24 hours ahead is outside the horizon');
assert.equal(run('findsEligible(input,now)',film('tmdb_11',11,'Скоро',4.5,.9,'high',[show(23)])),true);
assert.equal(run('findsEligible(input,now)',film('tmdb_12',12,'Без показов',4.5,.9,'high',[])),false,'no show, no find');
assert.equal(run('findsEligible(input,now)',film('tmdb_13',13,'Старые показы',4.5,.9,'high',[show(-100),show(-80)])),false,'only expired shows');

// Watchlist and watched exclusions from the loaded programme and enrichment index.
vm.runInContext("films=[{id:'listed',tmdbId:'20',title:'В списке',shows:[]},{id:'tmdb_21',title:'Тоже в списке',shows:[]}];enrichment={profile:null,films:{tmdb_22:{actualRating:4.5,prediction:null}}};",ui);
assert.equal(run('findsEligible(input,now)',film('tmdb_20',20,'Тот же TMDB',4.5,.9,'high',[show(-10)])),false,'same TMDB identity as a watchlist film');
assert.equal(run('findsEligible(input,now)',film('tmdb_21',21,'Тот же id',4.5,.9,'high',[show(-10)])),false,'same id as a watchlist film');
assert.equal(run('findsEligible(input,now)',film('tmdb_22',22,'Уже оценён',4.5,.9,'high',[show(-10)])),false,'a rated film is watched, not a find');
assert.equal(run('findsEligible(input,now)',film('tmdb_23',23,'Свободен',4.5,.9,'high',[show(-10)])),true);

// Ranking: rating, then probability, then the nearest end of availability; limit five; no filler.
vm.runInContext("films=[];enrichment={profile:null,films:{}};",ui);
const ranked=[
 film('tmdb_31',31,'Б рейтинг ниже',4.3,.95,'high',[show(-5)]),
 film('tmdb_32',32,'А лучший',4.6,.75,'high',[show(-5)]),
 film('tmdb_33',33,'В шанс ниже',4.3,.8,'high',[show(-5)]),
 film('tmdb_34',34,'Г заканчивается раньше',4.3,.8,'high',[show(-40)]),
 film('tmdb_35',35,'Д ещё один',4.1,.9,'high',[show(-5)]),
 film('tmdb_36',36,'Е ещё один',4.0,.9,'high',[show(-5)]),
 film('tmdb_37',37,'Ж седьмой',4.0,.85,'high',[show(-5)]),
];
assert.deepEqual(ids(run('buildFinds(input,now)',ranked)),['tmdb_32','tmdb_31','tmdb_34','tmdb_33','tmdb_35'],'rating, probability, nearest end, and at most five');
assert.equal(run('buildFinds(input,now).length',ranked.slice(0,2)),2,'two strong finds are two, not padded to three');
assert.equal(run('buildFinds(input,now).length',[ranked[0]]),1);
assert.equal(run('buildFinds(input,now).length',[]),0);
assert.equal(run('buildFinds(input,now).length',[film('tmdb_38',38,'Слабый',3.5,.9,'high',[show(-5)])]),0,'a weak film is never filler');
// The owner's floor and card count, named by the catalog answer, replace the built-in ones in this block only.
vm.runInContext('findsSource={...findsSource,finds:{minRating:3.5,minProbability:.5,cards:1}}',ui);
const mild=film('tmdb_38',38,'Слабый',3.5,.6,'high',[show(-5)]);
assert.deepEqual([run('buildFinds(input,now).length',[mild,ranked[0]]),run('buildFinds(input,now).length',[mild]),run('findsStrong(input.prediction)',mild)],[1,1,false]);
vm.runInContext('findsSource={...findsSource,finds:null}',ui);

// Canonical dedupe and franchise diversity.
const twins=[film('tmdb_41',41,'Дубль',4.5,.9,'high',[show(-5)]),{...film('tmdb_41b',41,'Дубль копия',4.5,.9,'high',[show(-3)]),id:'tmdb_41b'}];
assert.deepEqual(ids(run('buildFinds(input,now)',twins)),['tmdb_41'],'one entry per canonical identity');
const franchise=[film('tmdb_51',51,'Рокки',4.5,.9,'high',[show(-5)],{original:'Rocky'}),film('tmdb_52',52,'Рокки 2',4.5,.9,'high',[show(-3)],{original:'Rocky II'}),film('tmdb_53',53,'Другой фильм',4.4,.9,'high',[show(-5)],{original:'Other'})];
assert.deepEqual(ids(run('buildFinds(input,now)',franchise)),['tmdb_51','tmdb_53'],'the adjacent part with equal signals is skipped');
const divergent=[franchise[0],{...franchise[1],prediction:{...franchise[1].prediction,predictedRating:4.4}}];
assert.deepEqual(ids(run('buildFinds(input,now)',divergent)),['tmdb_51','tmdb_52'],'a different signal lets the second part through');
assert.equal(run('franchiseKey(input)',{original:'Крёстный отец: Часть II'}),run('franchiseKey(input)',{original:'Крёстный отец'}));
assert.equal(run('franchiseKey(input)',{original:'Mission: Impossible 2'}),'mission impossible');
assert.notEqual(run('franchiseKey(input)',{original:'Apollo 13'}),run('franchiseKey(input)',{original:'Apollo'}),'a two-digit title number is not stripped as a sequel marker when it is the only number');

// Airing line.
assert.match(run('findsAiring(input,now).text',film('tmdb_61',61,'Эфир',4.5,.9,'high',[show(-1,'Первый')])),/^Сейчас в эфире · Первый$/);
assert.equal(run('findsAiring(input,now).kind',film('tmdb_62',62,'Скоро',4.5,.9,'high',[show(5,'Второй')])),'next');
assert.match(run('findsAiring(input,now).text',film('tmdb_62',62,'Скоро',4.5,.9,'high',[show(5,'Второй')])), / · Второй$/);
assert.match(run('findsAiring(input,now).text',film('tmdb_63',63,'Архив',4.5,.9,'high',[show(-30,'Третий')])),/^Архив · Третий · до /);
assert.equal(run('findsAiring(input,now).kind',film('tmdb_64',64,'Приоритет эфира',4.5,.9,'high',[show(-30,'Третий'),show(-1,'Первый'),show(3,'Второй')])),'catchup','a ready archive wins over a live show and a future repeat (AIR-435: archive first)');
assert.equal(run('findsAiring(input,now).kind',film('tmdb_64',64,'Приоритет эфира',4.5,.9,'high',[show(-1,'Первый'),show(3,'Второй')])),'live','with no archive a live show is named before a future one');

// Card markup: NEW on the poster, the usual title, year, poster, prediction, at most two labels, the airing, a TMDB link instead of the watchlist film route.
const rich=film('tmdb_71',71,'Богатый',4.7,.82,'high',[show(-1,'Первый')],{original:'Rich Film',poster:'https://img.example/p.jpg',mechanics:['heist','investigation'],moods:['tense','dark'],genres:['Триллер','Драма']});
const card=run('findsCard(input,now)',rich);
assert.match(card,/^<article class="finds-card" data-finds-film="tmdb_71">/);
assert.doesNotMatch(card,/score-actual|score-none|МОЯ ОЦЕНКА|—|Нет оценки|has-both-scores/,'AIR-517: no own rating means no own-rating badge at all, no placeholder');
assert.equal((card.match(/class="score-badge/g)||[]).length,1,'AIR-517: one fact is one badge');
assert.doesNotMatch(card,/МОЯ ОЦЕНКА<\/span><strong>[0-9]/);
// AIR-517: a verified own rating next to the forecast gives two badges in the fixed order and the two-badge layout class; the rating alone never replaces the forecast.
vm.runInContext("enrichment={profile:null,films:{tmdb_71:{actualRating:4.5}}};",ui);
const both=run('findsCard(input,now)',rich);
assert.match(both,/^<article class="finds-card has-both-scores"/);
assert.match(both,/<span>МОЯ ОЦЕНКА<\/span><strong>4\.5<\/strong>[\s\S]*<span>ПРОГНОЗ<\/span><strong>4\.7<\/strong>/);
vm.runInContext("enrichment={profile:null,films:{tmdb_71:{actualRating:0}}};",ui);
assert.doesNotMatch(run('findsCard(input,now)',rich),/МОЯ ОЦЕНКА|has-both-scores/,'AIR-517: 0 is not a rating');
vm.runInContext("enrichment={profile:null,films:{}};",ui);
assert.match(card,/<div class="finds-poster"><span class="finds-badge" title="Находка вне твоего watchlist" aria-label="Находка вне watchlist">NEW<\/span>(?:<span class="soon-badge"[^>]*>[\s\S]*?<\/span>)?<img class="poster" src="https:\/\/img.example\/p.jpg"/);
assert.match(card,/score-predicted[^>]*><span>ПРОГНОЗ<\/span><strong>4\.7<\/strong><small>82% на 4\.0\+<\/small>/);
assert.match(card,/<h3><a class="film-open" href="\/film\/tmdb:71" data-film-id="film:tmdb:71">Богатый<\/a><a class="letterboxd-link"/,'AIR-387: the title opens the internal film page, then the icon');
assert.doesNotMatch(card.slice(0,card.indexOf('class="finds-actions"')),/themoviedb\.org|finds-title-link|<button/,'AIR-387: the title never jumps to TMDB');
// AIR-384: a verified TMDB movie without a stored canonical URL gets Letterboxd's own /tmdb/<id> redirect; the TMDB `url` itself is never a Letterboxd link.
assert.match(card,/<h3><a class="film-open" href="\/film\/tmdb:71" data-film-id="film:tmdb:71">Богатый<\/a><a class="letterboxd-link" href="https:\/\/letterboxd\.com\/tmdb\/71" target="_blank" rel="noopener noreferrer" title="Открыть в Letterboxd по TMDB id" aria-label="Открыть в Letterboxd по TMDB id">/,'redirect icon beside a plain-text title');
assert.equal((card.match(/<a /g)||[]).length,2,'the internal title link and the icon are the only links in the card');
{
 const lb='https://letterboxd.com/film/rich-film/',target=(f,o)=>JSON.parse(run('JSON.stringify(letterboxdTarget(input,'+JSON.stringify(o||{})+'))',f)||'null');
 const withIcon=run('findsCard(input,now)',{...rich,letterboxdUrl:lb});
 assert.match(withIcon,new RegExp('<h3><a class="film-open" href="/film/tmdb:71" data-film-id="film:tmdb:71">Богатый</a><a class="letterboxd-link" href="'+lb.replace(/[.\/]/g,'\\$&')+'" target="_blank" rel="noopener noreferrer" title="Открыть в Letterboxd" aria-label="Открыть в Letterboxd"'),'a stored canonical URL always wins and keeps the plain label');
 assert.doesNotMatch(withIcon,/letterboxd\.com\/tmdb\//,'no redirect next to a known canonical URL');
 assert.equal((withIcon.match(/<a /g)||[]).length,2,'the internal title link and the icon');
 // A catalog film's `url` is its TMDB page, not provenance: even a syntactically valid Letterboxd-looking `url` cannot override the verified redirect.
 for(const spoof of ['https://letterboxd.com/film/some-slug/','https://letterboxd.com/film/rich-film/']){
  const html=run('findsCard(input,now)',{...rich,url:spoof});
  assert.match(html,/href="https:\/\/letterboxd\.com\/tmdb\/71"/,'the redirect stays: '+spoof);
  assert.doesNotMatch(html,/some-slug|rich-film/,'the untrusted catalog url is not shown');
  assert.deepEqual(target({...rich,url:spoof},{catalog:true}),{href:'https://letterboxd.com/tmdb/71',kind:'tmdb-redirect'});
  assert.deepEqual(target({...rich,url:spoof,tmdbId:undefined,canonicalIdentity:undefined},{catalog:true}),null,'and without a verified id there is no icon at all');
  assert.deepEqual(target({...rich,url:spoof}),{href:spoof,kind:'canonical'},'a watchlist/local film still uses its own Letterboxd url');
  assert.deepEqual(target({...rich,url:spoof,letterboxdUrl:lb},{catalog:true}),{href:lb,kind:'canonical'},'a proven letterboxdUrl still wins for a catalog film');
 }
 // A malformed or unsafe stored value is never echoed: a verified id falls back to the redirect.
 for(const bad of ['https://www.themoviedb.org/movie/71','http://letterboxd.com/film/x/','https://letterboxd.com/film/x','https://letterboxd.com/film/X_y/','https://letterboxd.com.evil.example/film/x/','javascript:alert(1)','https://letterboxd.com/film/x/"onmouseover="a',42,null,{}]){
  const html=run('findsCard(input,now)',{...rich,letterboxdUrl:bad});
  assert.match(html,/href="https:\/\/letterboxd\.com\/tmdb\/71"/,'redirect for a bad stored value: '+String(bad));
  assert.doesNotMatch(html,/evil|javascript|onmouseover|themoviedb\.org/,'the untrusted value is not shown');
 }
 // Identity matrix: only canonicalIdentity exactly `tmdb:<n>` agreeing with a positive-integer tmdbId earns the redirect.
 // A Film admitted on the TMDB movie alone has that identity and no stored Letterboxd URL; the icon is still the browser redirect and nothing is persisted.
 assert.deepEqual(target({id:'tmdb_71',tmdbId:'71',title:'Only TMDB',canonicalIdentity:'tmdb:71'},{catalog:true}),{href:'https://letterboxd.com/tmdb/71',kind:'tmdb-redirect'});
 assert.deepEqual(target(rich,{catalog:true}),{href:'https://letterboxd.com/tmdb/71',kind:'tmdb-redirect'});
 assert.deepEqual(target({...rich,tmdbId:71},{catalog:true}),{href:'https://letterboxd.com/tmdb/71',kind:'tmdb-redirect'},'an integer tmdbId is the same id');
 assert.equal(target(rich),null,'the redirect is for catalog-only cards only: no fallback by default');
 assert.equal(target({...rich,url:'https://www.themoviedb.org/movie/71',letterboxdUrl:undefined},{}),null,'a local film without a proven URL gets no fallback');
 for(const [name,patch] of [
  ['zero id',{tmdbId:'0',canonicalIdentity:'tmdb:0'}],['negative id',{tmdbId:'-71',canonicalIdentity:'tmdb:-71'}],['fractional id',{tmdbId:'7.1',canonicalIdentity:'tmdb:7.1'}],
  ['leading zero',{tmdbId:'071',canonicalIdentity:'tmdb:071'}],['padded id',{tmdbId:' 71',canonicalIdentity:'tmdb: 71'}],['exponent',{tmdbId:'1e3',canonicalIdentity:'tmdb:1e3'}],
  ['too long',{tmdbId:'1234567890123',canonicalIdentity:'tmdb:1234567890123'}],['non-numeric',{tmdbId:'abc',canonicalIdentity:'tmdb:abc'}],
  ['injection',{tmdbId:'71"><script>',canonicalIdentity:'tmdb:71"><script>'}],['empty id',{tmdbId:'',canonicalIdentity:'tmdb:'}],
  ['missing id',{tmdbId:undefined}],['null id',{tmdbId:null}],['object id',{tmdbId:{}}],['unsafe integer',{tmdbId:2**60,canonicalIdentity:'tmdb:'+2**60}],
  ['identity mismatch',{canonicalIdentity:'tmdb:72'}],['tv identity',{canonicalIdentity:'tmdb_tv:71'}],['tv identity 2',{canonicalIdentity:'tmdb:tv:71'}],
  ['no identity',{canonicalIdentity:undefined}],['null identity',{canonicalIdentity:null}],['wrong case',{canonicalIdentity:'TMDB:71'}],['namespaced',{canonicalIdentity:'film:tmdb:71'}],
  ['letterboxd id only',{tmdbId:undefined,canonicalIdentity:undefined,id:'heat-1995'}]]){
  assert.equal(target({...rich,...patch},{catalog:true}),null,'no icon: '+name);
  assert.doesNotMatch(run('findsCard(input,now)',{...rich,...patch}),/letterboxd-link/,'card without icon: '+name);
 }
 // A title or year alone proves nothing.
 assert.equal(target({title:'Богатый',year:2020,id:'x'},{catalog:true}),null);
}
assert.match(card,/<p class="original">Rich Film<\/p>/);
assert.match(card,/<span class="film-year">2020 · 100 мин<\/span>/);
assert.match(card,/<div class="film-tags">Триллер · Драма<\/div>/);
assert.match(card,/<div class="film-moods finds-labels"><span>Ограбление<\/span><span>Напряжённый<\/span><\/div>/,'one mechanic and one mood, two labels at most');
assert.match(card,/<p class="finds-airing" data-airing="live">Сейчас в эфире · Первый<\/p>/);
assert.match(card,/data-started-id="tmdb_71"/,'a find has the started control');
assert.doesNotMatch(card,/Последний шанс/,'no last-chance control on a find');
assert.equal((card.match(/data-film-id=/g)||[]).length,1,'the title link is the only film opener');
const bare=run('findsCard(input,now)',{...film('tmdb_72',72,'Голый',4.0,.7,'medium',[show(-30)],{fingerprint:null,moods:[]}),url:null,poster:null,runtime:null,genres:[]});
assert.match(bare,/<h3><a class="film-open" href="\/film\/tmdb:72" data-film-id="film:tmdb:72">Голый<\/a><a class="letterboxd-link" href="https:\/\/letterboxd\.com\/tmdb\/72"/,"a missing url does not matter: the verified TMDB id still gives the redirect icon");
assert.match(bare,/no-poster/);
assert.doesNotMatch(bare,/finds-labels/,'no labels block without known facets');
assert.match(bare,/<span class="film-year">2020<\/span>/);
assert.match(run('findsCard(input,now)',film('tmdb_73',73,'<Опасный>',4.5,.9,'high',[show(-1)],{original:'<b>x</b>'})),/&lt;Опасный&gt;/);

// Rendering: hidden before the catalog loads, hidden at zero, visible with cards, and gone again once the source excludes the film.
vm.runInContext("report={runId:'run',films:[]}",ui);
assert.equal(run('renderFinds(now).length',null),0);
assert.equal(nodes['#finds'].hidden,true,'hidden before the catalog is loaded');
vm.runInContext('findsSource={films:[],ready:true,error:false,programmeRunId:"run",generatedAt:null}',ui);
assert.equal(run('renderFinds(now).length',null),0);
assert.equal(nodes['#finds'].hidden,true,'hidden at zero candidates');
assert.equal(nodes['#finds-cards'].innerHTML,'');
ui.catalogFilms=ranked;
vm.runInContext('findsSource={films:catalogFilms,ready:true,error:false,programmeRunId:"run",generatedAt:null}',ui);
assert.equal(run('renderFinds(now).length',null),5);
assert.equal(nodes['#finds'].hidden,false);
assert.equal((nodes['#finds-cards'].innerHTML.match(/class="finds-card"/g)||[]).length,5);
assert.equal(nodes['#finds-caption'].textContent,'5 фильмов вне watchlist: сильный прогноз и реальный показ');
vm.runInContext("films=[{id:'tmdb_32',tmdbId:'32',title:'Теперь в watchlist',shows:[]}];enrichment={profile:null,films:{tmdb_31:{actualRating:4,prediction:null}}};",ui);
assert.deepEqual(ids(run('renderFinds(now)',null)),['tmdb_34','tmdb_33','tmdb_35','tmdb_36','tmdb_37'],'a film added to the watchlist or rated disappears on the next render');
assert.equal(nodes['#finds-caption'].textContent,'5 фильмов вне watchlist: сильный прогноз и реальный показ');
vm.runInContext("films=[];enrichment={profile:null,films:{}};",ui);
ui.catalogFilms=[ranked[1]];
vm.runInContext('findsSource={films:catalogFilms,ready:true,error:false,programmeRunId:"run",generatedAt:null}',ui);
assert.equal(run('renderFinds(now).length',null),1);
assert.equal(nodes['#finds-caption'].textContent,'1 фильм вне watchlist: сильный прогноз и реальный показ');
assert.equal(run(`renderFinds(now+200*${hour}).length`,null),0,'an expired catch-up hides the section without a new fetch');
assert.equal(nodes['#finds'].hidden,true);

// Generation freshness: the cached catalog answer is shown only while the loaded programme is on the generation it was computed for.
const queue=[];
ui.fetch=async()=>{const next=queue.shift();if(!next)throw new Error('no response queued');if(next.error)throw new Error('network');return {ok:next.ok,status:next.status,json:async()=>next.body};};
const answer=(run,films)=>({ok:true,status:200,body:{programmeRunId:run,pinned:true,generatedAt:null,films}});
const shown=()=>(nodes['#finds-cards'].innerHTML.match(/class="finds-card"/g)||[]).length;
vm.runInContext("films=[];enrichment={profile:null,films:{}};report={runId:'G1',films:[]};findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false};",ui);
queue.push(answer('G1',ranked));
assert.equal(await run('loadCatalog()',null),true);
assert.equal(nodes['#finds'].hidden,false,'a G1 programme with a G1 catalog shows the finds');
assert.equal(shown(),5);
// Programme first: it moves to G2 while the catalog for G2 is still copying and answers 409.
vm.runInContext("report={runId:'G2',films:[]};renderFinds(now)",ui);
assert.equal(nodes['#finds'].hidden,true,'a generation change hides the old-generation finds before the catalog answers');
assert.equal(shown(),0);
queue.push({ok:false,status:409});
assert.equal(await run('loadCatalog()',null),false);
assert.equal(nodes['#finds'].hidden,true,'a 409 for the new generation keeps the section hidden');
assert.equal(run('findsSource.programmeRunId',null),'G1','the failed refresh does not relabel the cached answer');
assert.equal(run('findsSource.error',null),true);
queue.push(answer('G2',ranked));
assert.equal(await run('loadCatalog()',null),true);
assert.equal(nodes['#finds'].hidden,false,'a successful G2 answer restores the section');
assert.equal(shown(),5);
// Same-generation transient failures keep the eligible finds.
queue.push({ok:false,status:503});
assert.equal(await run('loadCatalog()',null),false);
assert.equal(nodes['#finds'].hidden,false,'a 503 while the programme stays on G2 keeps the finds');
queue.push({error:true});
assert.equal(await run('loadCatalog()',null),false);
assert.equal(nodes['#finds'].hidden,false,'a network error while the programme stays on G2 keeps the finds');
assert.equal(shown(),5);
assert.deepEqual(ids(run('renderFinds(now)',null)),['tmdb_32','tmdb_31','tmdb_34','tmdb_33','tmdb_35']);
// Catalog first: a G3 answer arrives while the programme is still on G2, then the programme reaches G3.
queue.push(answer('G3',ranked));
assert.equal(await run('loadCatalog()',null),true);
assert.equal(nodes['#finds'].hidden,true,'a catalog answer for a generation the programme has not reached is not shown');
vm.runInContext("report={runId:'G3',films:[]};renderFinds(now)",ui);
assert.equal(nodes['#finds'].hidden,false,'the programme reaching that generation shows it');
assert.equal(shown(),5);
// Freshness cannot be justified without both generation ids.
vm.runInContext("findsSource={...findsSource,programmeRunId:null};renderFinds(now)",ui);
assert.equal(nodes['#finds'].hidden,true,'a catalog answer without a generation is not shown');
vm.runInContext("findsSource={...findsSource,programmeRunId:'G3'};report={films:[]};renderFinds(now)",ui);
assert.equal(nodes['#finds'].hidden,true,'a programme without a run id cannot vouch for the catalog');
vm.runInContext("report={runId:'G3',films:[]};renderFinds(now)",ui);
assert.equal(nodes['#finds'].hidden,false);
// A first load that fails is an unavailable catalog, not an empty Finds list.
vm.runInContext("findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false};report={runId:'G1',films:[]};",ui);
queue.length=0;queue.push({ok:false,status:503});
assert.equal(await run('loadCatalog()',null),false);
assert.equal(nodes['#finds'].hidden,false,'an unavailable catalog is shown, not hidden as empty');
assert.match(nodes['#finds-cards'].innerHTML,/Каталог сейчас недоступен/);
assert.equal(shown(),0);
// One Retry-After on 503 is retried once; a later 200 is success.
let userReads=0;
const retryFetch=async()=>{
 userReads++;
 if(userReads===1)return {ok:false,status:503,headers:{get:name=>name==='Retry-After'?'0':null},json:async()=>({error:'fence',code:'discovery_fence'})};
 const ok=answer('G1',ranked);return {ok:true,status:200,json:async()=>ok.body};
};
ui.fetch=retryFetch;
vm.runInContext('findsLoading=false;findsSource={films:[],programmeRunId:null,generatedAt:null,ready:false,error:false};report={runId:\'G1\',films:[]};',ui);
assert.equal(await run('loadCatalog()',null),true);
assert.equal(userReads,2,'one bounded retry');
assert.equal(shown(),5);
assert.match(app,/else updateSourceInfo\(\);\n\s+renderFinds\(\);/,'every programme refresh re-evaluates the section');
assert.match(app,/findsSource=\{\.\.\.findsSource,error:true\};\n\s+catalogFilterKey=wanted;\n\s+renderFinds\(\);/,'a failed catalog refresh re-evaluates the section');
{
 const coverage={mechanicsAsserted:0,mechanicsSupported:0,keyApplicable:0,keyConcrete:0,keySupported:0,keyUnknown:0,keyNotApplicable:0,genrePresent:0,genreSupported:0};
 const hash='ab'.repeat(32);
 const legacy={assessmentVersion:1,level:'low',status:'legacy',reasonCodes:['legacy_no_evidence'],coverage,fingerprintHash:hash};
 const pageFilm=(id,tmdb,title,year,offset)=>({
  ...film(id,tmdb,title,4.5,.8,'high',[show(offset,'Первый')],{year,genres:['боевик'],prediction:{confidenceAssessment:legacy,fingerprintHash:hash}}),
  availability:{state:'available',label:'Доступно',appearsAt:null,appearsAtKnown:null,appearsAtEstimated:null,archiveUntil:now+62*hour,onAir:false}
 });
 const page=[pageFilm('tmdb_11134',11134,'Один',1985,-10),pageFilm('tmdb_31606',31606,'Два',1990,-8),pageFilm('tmdb_10753',10753,'Три',1999,-6)];
 const runId='933bc87b-1111-4111-8111-111111111111';
 vm.runInContext("films=[];enrichment={profile:null,films:{}};state.sort='personal';state.sortExplicit=true;state.genres=new Set(['Боевик']);state.from=1985;state.to=1999;state.channels=new Set(['Первый']);state.startedOnly=false;state.viewing='any';state.myRating=null;",ui);
 vm.runInContext(`report={runId:${JSON.stringify(runId)},films:[]};findsSource={films:${JSON.stringify(page)},programmeRunId:${JSON.stringify(runId)},generatedAt:null,ready:true,error:false,personReader:{mode:'legacy',generation:1}};`,ui);
 assert.deepEqual(ids(run('renderFinds(now)',null)),['tmdb_11134','tmdb_31606','tmdb_10753'],'a 200 page of three GET films paints under genre Боевик, years 1985–1999, channel, sort=personal, personReader legacy');
 assert.equal(nodes['#finds'].hidden,false);
 assert.equal((nodes['#finds-cards'].innerHTML.match(/class="finds-card"/g)||[]).length,3);
 assert.equal(page.length<=5,true,'FINDS_LIMIT is not why three films vanish');
 vm.runInContext('state.startedOnly=true;renderFinds(now)',ui);
 assert.equal(nodes['#finds'].hidden,true,'started=1 still hides Finds');
 assert.equal((nodes['#finds-cards'].innerHTML.match(/class="finds-card"/g)||[]).length,0);
}
console.log('Finds: thresholds, window, watchlist and watched exclusions, ranking, limit, no filler, dedupe, franchise, airing, NEW card, hidden empty section and generation freshness passed');
