// AIR-1232 (ADR 0318): the built Worker's prediction executor on the fenced-and-flipped schema: off by default, the shadow run writes no prediction, `on` commits through the batch contract. Offline: fake AI and network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import * as PredictionD1 from '../src/prediction-d1.js';
import {workerBundle} from './worker-bundle.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {FACTS_SYSTEM,PREDICT_SYSTEM,scrubTarget,withoutTarget,cleanFacts,verifyFacts,usableFacts,parseAnswer,buildFingerprint,buildPrediction,DIMENSIONS,GENERAL_DIMENSIONS,GENRE_DIMENSIONS} from '../src/prediction-executor-prompt.js';
import {readExamples,readCollectionBacklog,searchWeb} from '../src/prediction-executor-sources.js';
import {ARM_FACTS_SYSTEM,ASPECTS,cleanAspects,withoutPublicSections,generalQuery,hasPublicOpinion,relevantPage,reviewPage,withoutScores,targetedQuery,pageText,rankCandidates,readPublication,readPublications,safePageUrl,withoutPublicOpinion} from '../src/prediction-executor-research.js';
import {computeFilm,runPredictionExecutor,ensurePredictionExecutor,retryDelayMs,KICK_BUCKET_MS} from '../src/prediction-executor.js';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const PLANTED=['IMDb 7.9/10','92% on Rotten Tomatoes','grossed $300 million','critically acclaimed','won an Academy Award','Рейтинг Кинопоиска 8,1','4 out of 5 stars'];
const planted=PLANTED.join('. ')+'.';
const QUOTE='The crew plans a heist.';
const PAGE_MARK='The keeper rebuilds the lamp from a broken engine and hides it from the captain.';
const page=body=>new Response('<html><head><script>var x="<p>no</p>"</script></head><body><nav><p>menu</p></nav><article><p>'+body+'</p></article></body></html>',{headers:{'content-type':'text/html; charset=utf-8'}});

// Arms A-D: the queries, the sharing of searches, the access types, and no public score in any final model input.
async function armCases({env,run,prompts,predicted,count}){
 const saved={ai:env.AI,fetch:globalThis.fetch},limits=[],queries=[],inputs=[],asked=[];
 const aspects=observed=>Object.fromEntries(Object.keys(ASPECTS).map(key=>[key,key==='humor'?['not_applicable','own']:observed||key!=='action'?['The crew opens the vault with a tide table. '+planted,1,QUOTE]:['Guessed scene','own']]));
 let complete=false,found=true,film=null;
 env.AI={
  websearch:async({query,limit})=>{
   queries.push(query);limits.push(limit);const n=queries.length,targeted=query.endsWith('фильм рецензия');
   film??=/^(.*) (\d{4}) (?:film plot ending review|фильм рецензия)$/.exec(query);
   const named=film?film[1]+' ('+film[2]+')':'Another film';
   const about=targeted&&!found?'Another film (1950)':named;
   return Response.json({items:[
    {url:'https://review-one.example.org/'+n,title:about+' | IMDb',description:'The crew plans a heist. '+planted},
    {url:'https://www.imdb.com/title/tt1/',title:about,description:'Cast list of the film.'},
    {url:'https://paywalled.example.net/a',title:about+' review',description:'An excerpt only.'}],metadata:{}});},
  run:async(model,input)=>{
   inputs.push(input.messages);
   const extraction=input.messages[0].content.startsWith('Извлеки');
   return {response:JSON.stringify(extraction?{setup:'A heist. '+planted,execution:{plot_engine:['strong',1,QUOTE]},plotMechanics:[['heist',1,QUOTE]],moodLabels:['напряжённый'],strengths:[[planted,1,QUOTE]],aspects:aspects(complete)}:{ratingBasis:'ok',probability4Plus:.6,predictedRating:4}),usage:{prompt_tokens:10,completion_tokens:10}};
  },
 };
 globalThis.fetch=async(input,init)=>{
  const url=String(input?.url??input);
  if(url.startsWith('https://en.wikipedia.org/'))return Response.json({query:{pages:[{extract:'Plot of the film. '+planted+' '+'The crew waits. '.repeat(300)}]}});
  if(url.startsWith('https://api.themoviedb.org/')||url.startsWith('https://www.wikidata.org/'))return saved.fetch(input,init);
  asked.push(url);
  assert.equal(init.redirect,'manual');
  if(url.startsWith('https://review-one.'))return page((PAGE_MARK+' '+planted+' ').repeat(30));
  return new Response('',{status:403});
 };
 try{
  const writes=()=>['film_prediction_version','prediction_run_manifest','film_prediction_research'].map(count),before=writes();
  prompts.length=0;
  const out=await run({filmIds:[predicted],arms:['A','B','C','D']});
  assert.equal(out.status,'done',JSON.stringify(out));
  const {arms,queries:asked4,inputPrefix,systems}=out.results[0];
  assert.deepEqual(Object.keys(arms),['A','B','C','D']);
  assert.deepEqual(queries,asked4,'each query once, shared by the arms');
  assert.deepEqual([queries.length,limits],[2,[5,10]],'two paid calls: arm A\'s serves as the addition of arm C');
  assert.match(queries[0],/film plot ending review$/);assert.match(queries[1],/ \d{4} фильм рецензия$/);
  assert.ok(arms.C.sources.some(source=>source.query===queries[0])&&!arms.B.sources.some(source=>source.query===queries[0]),'a missing aspect adds the general query to arm C only');
  assert.deepEqual([arms.B.missing,arms.B.aspects.action.status,arms.B.aspects.humor.status,arms.B.aspects.finale.status],[['action'],'unconfirmed','not_applicable','observed']);
  assert.deepEqual(cleanAspects({competence:['seen',3]},true,3,2).competence.basis,'publication');
  assert.deepEqual(Object.values(arms).map(arm=>[arm.rating,arm.p4]),Array(4).fill([4,.6]));
  const access=arm=>Object.fromEntries(arm.sources.map(source=>[source.url,source.access]));
  assert.ok(Object.entries(access(arms.C)).every(([url,value])=>url.includes('wikipedia')?value!=='snippet':value==='snippet'),'before arm D only the article is read');
  const read=arms.D.sources.filter(source=>source.url==='https://review-one.example.org/2');
  assert.deepEqual(read.map(source=>[source.kind,source.access]),[['search','snippet'],['publication','full']],'arm D keeps the excerpt and adds the page');
  assert.ok(arms.D.input.extraction.startsWith(arms.C.input.extraction),'arm D is arm C plus reading');
  assert.ok(asked.length<=3,'three page requests a Film, rejected ones included: '+asked.length);
  assert.ok(arms.C.observedBy.snippet.length&&!arms.C.observedBy.publication.length,'an excerpt is never counted as a read review');
  assert.ok(!arms.D.sources.some(source=>source.kind==='publication'&&source.url.includes('paywalled')));
  assert.equal(arms.D.sources.filter(source=>source.kind==='publication').length,1,'one publication per site');
  assert.ok(!asked.some(url=>url.includes('imdb')),'a database is never read');
  assert.ok(arms.D.assessment.sources.some(source=>source.access==='full_text'&&source.ref.startsWith('https://review-one.')));
  // the publication reaches the model and is not returned; the returned input is otherwise the one that was sent
  const extractions=inputs.filter(messages=>messages[0].content.startsWith('Извлеки')),predictions=inputs.filter(messages=>!messages[0].content.startsWith('Извлеки'));
  assert.deepEqual([extractions.length,predictions.length],[4,4]);
  assert.ok(extractions[3][1].content.includes(PAGE_MARK));
  assert.ok(!JSON.stringify(out).includes(PAGE_MARK),'no publication text is stored');
  assert.deepEqual([systems.extraction,inputPrefix.extraction+arms.B.input.extraction],[extractions[1][0].content,extractions[1][1].content]);
  assert.deepEqual([systems.prediction,inputPrefix.prediction+arms.D.input.prediction],[predictions[3][0].content,predictions[3][1].content]);
  // the shared filter, over every final model input
  for(const messages of inputs){
   const body=messages[1].content.replace(/https:[^"\s\\]+/g,'').split('ФИЛЬМ:').slice(1).join(' ');
   assert.ok(body.length>100);
   for(const score of PLANTED)assert.ok(!messages[1].content.includes(score),score);
   assert.ok(!hasPublicOpinion(body.replace(/"(letterboxdUri|tmdbUri)":"",?/g,'')),body);
   assert.match(messages[0].content,/репутаци/);
  }
  // nothing missing: C and D's base repeat B without a second query
  complete=true;queries.length=0;inputs.length=0;
  const full=(await run({filmIds:[predicted],arms:['B','C']})).results[0].arms;
  assert.deepEqual([queries.length,inputs.length,full.C],[1,2,{sameAs:'B',rating:4,p4:.6}]);
  // full execution claims give a higher confidence with review observations; with the article alone the code marks it low and tells the model
  const answered=env.AI.run;
  const observedFrom=source=>async(model,input)=>{
   const out=await answered(model,input);
   if(!input.messages[0].content.startsWith('Извлеки'))return out;
   const facts=JSON.parse(out.response);
   facts.execution=Object.fromEntries(Object.entries(GENERAL_DIMENSIONS).map(([key,values])=>[key,[values[0],1,QUOTE]]));
   facts.aspects=Object.fromEntries(Object.keys(ASPECTS).map(key=>[key,['The crew opens the vault.',source,source==='wiki'?'The crew waits. The crew waits.':source===2?'Cast list of the film.':QUOTE]]));
   return {...out,response:JSON.stringify(facts)};
  };
  // source 2 is the database title card: it is input, and its retelling is no review
  for(const [name,source,low] of [['B',1,false],['B','wiki',true],['B',2,true],['A',1,false],['A',2,true]]){
   env.AI.run=observedFrom(source);inputs.length=0;
   const arm=(await run({filmIds:[predicted],arms:[name]})).results[0].arms[name];
   assert.deepEqual([arm.prediction.confidence==='low',arm.fingerprint.confidence==='low',JSON.parse(arm.input.prediction).reviewObservations],[low,low,low?'нет':undefined],String(source));
   assert.match(inputs.at(-1)[0].content,/reviewObservations «нет».*не повышает/s);
  }
  env.AI.run=answered;
  // no relevant page: the general query follows the targeted one, and C has nothing left to add
  complete=false;found=false;queries.length=0;
  const fallback=(await run({filmIds:[predicted],arms:['B','C']})).results[0].arms;
  assert.deepEqual([queries.length,queries[1].endsWith('film plot ending review'),fallback.C.sameAs],[2,true,'B']);
  assert.ok(fallback.B.sources.filter(source=>source.query).every(source=>source.query===queries[1]),'a foreign page reaches no model');
  for(const payload of [{filmIds:[predicted],arms:['F']},{filmIds:[predicted],arms:[]},{filmIds:[1,2,3,4].map(n=>'film:'+n),arms:'A'},{filmIds:[predicted],arms:'A',compareModels:[]}])assert.equal((await run(payload)).reason,'invalid_arm_run',JSON.stringify(payload));
  assert.deepEqual(writes(),before,'a research arm writes no prediction, run or research');
  await reviewArm({env,run,predicted,aspects,queries,inputs});
 }finally{env.AI=saved.ai;globalThis.fetch=saved.fetch;}
}

// Arm E: the review search, and Kinopoisk viewer reviews only when it left no review observation; no score to the model, no review text in the
// output, and no failure of the run.
async function reviewArm({env,run,predicted,aspects,queries,inputs}){
 const saved=globalThis.fetch,calls=[],answered=env.AI.run,mark='The father chooses his daughter in the last scene.';
 let claim='77407',status=200,searchEvidence=false,cited=4;
 globalThis.fetch=async(input,init)=>{
  const url=String(input?.url??input);
  if(url.includes('wbgetclaims')){calls.push(url);return Response.json({claims:claim?{P2603:[{mainsnak:{datavalue:{value:claim}}}]}:{}});}
  if(url.startsWith('https://api.themoviedb.org/')){const body=await (await saved(input,init)).json();return Response.json({...body,external_ids:{...body.external_ids,imdb_id:'tt1'}});}
  if(!url.startsWith('https://kinopoiskapiunofficial.tech/'))return saved(input,init);
  calls.push(url);assert.deepEqual([init.headers['X-API-KEY'],init.redirect],['test-key','manual']);
  if(status!==200)return new Response('',{status});
  if(url.includes('?imdbId=tt1'))return Response.json({items:[{kinopoiskId:5,imdbId:'tt1'}]});
  return Response.json({total:1,items:[{type:'POSITIVE',author:'Somebody',title:'Отзыв',description:mark+' Моя оценка 7 из 10. Восемь из десяти. Фильм вторичен.'}]});
 };
 // excerpts are 1-3; the review is the material after them. Without search evidence every observation of the search rests on the article.
 env.AI.run=async(model,input)=>{
  const out=await answered(model,input);
  if(!input.messages[0].content.startsWith('Извлеки'))return out;
  const reviewed=input.messages[1].content.includes('(отзыв зрителя'),source=reviewed?cited:searchEvidence?1:'wiki';
  // only the extraction that holds reviews is told that a review is a source
  assert.equal(input.messages[0].content.includes('отзывы зрителей с пометкой'),reviewed);
  return {...out,response:JSON.stringify({...JSON.parse(out.response),aspects:Object.fromEntries(Object.keys(ASPECTS).map(key=>[key,['The father chooses his daughter.',source,reviewed?mark:searchEvidence?QUOTE:'The crew waits. The crew waits.']]))})};
 };
 const arm=async()=>{inputs.length=0;calls.length=0;queries.length=0;const out=await run({filmIds:[predicted],arms:['E']});assert.equal(out.status,'done');assert.ok(queries.length>=1&&queries.length<=2);return [out,out.results[0].arms.E];};
 try{
  searchEvidence=true;env.KINOPOISK_API_KEY='test-key';
  assert.deepEqual([(await arm())[1].kinopoisk,calls],[{fired:false,reason:'search_has_review_evidence'},[]]);
  searchEvidence=false;delete env.KINOPOISK_API_KEY;
  const [,none]=await arm();
  assert.deepEqual([none.kinopoisk.outcome,none.prediction.confidence,calls],['no_key','low',[]]);
  env.KINOPOISK_API_KEY='test-key';
  const [out,read]=await arm(),sent=inputs[1][1].content;
  assert.ok(sent.includes(mark)&&!/7 из 10|из десяти|вторичен|Somebody|POSITIVE/.test(sent),sent);
  assert.ok(!JSON.stringify(out).includes(mark)&&!JSON.stringify(out).includes('test-key'),'no review text and no key in the output');
  assert.deepEqual([read.kinopoisk,read.aspects.finale.basis,calls.length],[{fired:true,reason:'no_review_evidence',outcome:'used',id:'77407',reviews:1},'viewer_review',2]);
  assert.match(calls[1],/\/films\/77407\/reviews\?page=1$/);
  // the number as the materials show it is the same source
  cited='[4]';
  assert.deepEqual([(await arm())[1].aspects.finale.basis,(await arm())[1].observedBy.viewer_review.length>0],['viewer_review',true]);
  assert.equal(cleanAspects({finale:['seen','[4]']},true,4,3).finale.status,'unconfirmed','other arms read the source as before');
  cited=4;
  claim=null;
  assert.equal((await arm())[1].kinopoisk.id,'5','without a Wikidata id the API is searched by the IMDb id');
  assert.equal(calls.length,3,'one claim read, one id search, one reviews request');
  for(status of [302,402,429,500]){
   const [,skipped]=await arm();
   assert.deepEqual([skipped.kinopoisk.outcome,skipped.kinopoisk.status,skipped.rating,inputs.length],['api_unavailable',status,4,2],'the arm goes on with the search');
  }
 }finally{globalThis.fetch=saved;env.AI.run=answered;delete env.KINOPOISK_API_KEY;}
}

// The reading of a publication: https public hosts only, on every hop; capped, typed by access, reprints not counted.
async function pageCases(){
 for(const url of ['http://a.example.org/','https://127.0.0.1/','https://2130706433/','https://0x7f.1/','https://[::1]/','https://localhost/','https://db.internal/','https://a.local/','https://user:pass@a.example.org/','https://a.example.org:8443/','file:///etc/passwd','nonsense'])assert.equal(safePageUrl(url),null,url);
 assert.ok(safePageUrl('https://a.example.org/x'));
 filterCases();
 const text='Sentence about the plot of the film. '.repeat(60),visited=[];
 const via=answers=>async url=>{visited.push(url);return answers(url);};
 assert.deepEqual(await readPublication('https://a.example.org/',via(()=>new Response('',{status:302,headers:{location:'https://169.254.169.254/'}}))),{access:'snippet',text:''});
 assert.equal(visited.length,1,'a redirect to an address is not followed');
 assert.equal((await readPublication('https://a.example.org/',via(()=>page(text)))).access,'full');
 assert.equal((await readPublication('https://a.example.org/',via(()=>page(text+' Subscribe to continue reading.')))).access,'partial');
 const long=await readPublication('https://a.example.org/',via(()=>page(text.repeat(20))));
 assert.deepEqual([long.access,long.text.length<=8000],['partial',true]);
 assert.equal((await readPublication('https://a.example.org/',via(()=>new Response(text,{headers:{'content-type':'application/pdf'}})))).access,'snippet');
 assert.equal((await readPublication('https://a.example.org/',via(()=>{throw new Error('down');}))).access,'snippet');
 assert.equal(pageText('<p>a &amp; b<p>'+'<script'.repeat(3)),'a & b');
 const same=await readPublications(['https://a.one.org/','https://b.one.org/','https://two.org/','https://three.org/'],via(url=>page(url.includes('three')?'Another reading of the same film entirely, with its own words and scenes. '.repeat(10):text)));
 assert.deepEqual(same.map(one=>one.candidate),['https://a.one.org/','https://three.org/'],'one per site and a reprint is not independent');
 const before=visited.length;
 await readPublications(['https://1.org/','https://2.org/','https://3.org/','https://4.org/'],via(()=>new Response('',{status:403})));
 assert.equal(visited.length-before,3,'rejected pages count against the three requests');
 assert.deepEqual(rankCandidates(['https://a.com/','https://b.fr/','https://en.wikipedia.org/x'],{language:'fr',countries:['FR']}),['https://b.fr/','https://a.com/']);
 const film={original:'Amélie',year:2001};
 assert.equal(targetedQuery(film),'Amélie 2001 фильм рецензия');
 assert.ok(targetedQuery({original:'word '.repeat(80),year:2001}).split(' ').length<=50);
 assert.equal(generalQuery(film),'Amélie 2001 film plot ending review','arm A is the current query');
 relevanceCases();
 assert.deepEqual(withoutPublicOpinion({a:'He escapes. Metascore 80.',b:['Получил премию зрителей.','Они бегут.']}),{a:'He escapes.',b:['Они бегут.']});
}

function scoreCases(){
 for(const score of ['Ставлю восьмерку.','Ставлю пять.','Ставлю фильму твердую четверку.','Твердая 8.','Оценка: семь.','Моя оценка 7 из 10.','Итог — 6.5.','a solid 8','I give it an eight.','I would rate this 7.','8/10'])
  assert.equal(withoutScores(score),'',score);
 for(const kept of ['Герои ставят три палатки у реки.','Итог побега предрешён.','Твердая рука режиссёра видна в финале.','Она ставит пьесу.','He gives one of the guards a key.','The solid acting carries the ending.'])
  assert.equal(withoutScores(kept),kept,kept);
}

function relevanceCases(){
 scoreCases();
 const film={original:'Noah',title:'Ной',year:2014,directors:['Darren Aronofsky']};
 const row=(url,name,text='')=>({url,name,text});
 for(const one of [row('https://a.org/x','Noah (2014) review'),row('https://a.ru/x','«Ной» — рецензия','Фильм Aronofsky'),row('https://a.org/reviews/noah-2014','A review')])assert.ok(relevantPage(one,film),one.name);
 for(const one of [row('https://a.org/x','Noahs Ark (2014)'),row('https://a.org/x','A review','Noah 2014'),row('https://a.org/noah','Noah review','no year, no director'),
  row('https://a.org/x','Noah (1998) review','2014'),row('https://en.wikipedia.org/wiki/Noah','Noah 2014'),row('https://www.ozon.ru/noah','Noah 2014'),row('https://a.org/shop/noah','Noah 2014'),
  row('https://a.org/x','Noah interview, 2014'),row('https://a.org/x','Интервью: «Ной» 2014')])assert.ok(!relevantPage(one,film),one.url+' '+one.name);
 assert.ok(!relevantPage(row('https://x.com/noah','Noah (2014)'),film),'a social network is no page about the Film');
 // Reddit is input; only an excerpt that speaks as a reviewer counts, whatever its address
 const thread='https://www.reddit.com/r/reviews/comments/1/noah/';
 assert.ok(relevantPage(row(thread,'Noah (2014)','Official discussion.'),film)&&!reviewPage(row(thread,'Noah (2014)','Official discussion.'),film));
 assert.ok(reviewPage(row(thread,'Noah (2014)','I thought the ending was quiet.'),film));
 // a database: a review page or visible review text counts, a title card or cast list is input only
 for(const url of ['https://www.kinopoisk.ru/film/1/reviews/','https://www.kinopoisk.ru/review/2/','https://www.imdb.com/title/tt1/reviews','https://www.imdb.com/review/rw1/','https://www.rottentomatoes.com/m/noah/reviews','https://www.metacritic.com/movie/noah/critic-reviews/'])
  assert.ok(reviewPage(row(url,'Noah (2014)','The ark.'),film),url);
 for(const [url,text] of [['https://www.kinopoisk.ru/film/1/','Ной строит ковчег. Рецензии: 12.'],['https://www.imdb.com/title/tt1/fullcredits','Cast list.'],['https://www.themoviedb.org/movie/1','A man builds an ark.']]){
  assert.ok(relevantPage(row(url,'Noah (2014)',text),film),url);assert.ok(!reviewPage(row(url,'Noah (2014)',text),film),url);
 }
 assert.ok(reviewPage(row('https://www.kinopoisk.ru/film/1/','Noah (2014)','Мне показалось, что финал сыгран тихо.'),film));
 assert.ok(reviewPage(row('https://a.org/x','Noah (2014) review','The ark.'),film),'a plot-only excerpt under a review title counts');
 assert.ok(!reviewPage(row('https://a.org/x','Noah (2014)','The ark.'),film),'a page that does not call itself a review is none');
 assert.ok(relevantPage(row('https://a.org/x','The Interview (2014) review'),{original:'The Interview',year:2014}));
 assert.ok(relevantPage(row('https://a.org/x','Blade Runner 2049 review','Released in 2017'),{original:'Blade Runner 2049',year:2017}));
}

// A critic's description of how the Film is made stays; a bare verdict leaves.
function verdictCases(){
 for(const sentence of ['Critics noted that the villain has no clear motive.','Writing in The Guardian, the critic said the ending lets the daughter make the choice.','Reviewers praised the restrained performance of the lead.','The trader hides a loss in derivatives.','The weather is unpredictable.','Он ведёт себя непредсказуемо.'])assert.equal(withoutPublicOpinion(sentence),sentence);
 for(const sentence of ['The story is derivative.','We have seen it all before.','This is a must-see.','Фильм вторичный.','Сюжет вторичен.','Картина грешит вторичностью.','Финал предсказуем.','The ending is predictable.','We have seen this before.','You have seen that before.','There is nothing we haven\'t seen.','Nothing we have not seen.','Мы всё это уже видели.','Обязательно к просмотру.','Reviews were mixed reviews at best.'])assert.equal(withoutPublicOpinion(sentence),'',sentence);
}

// PR 2639 review: a bare word is plot, the same word about a film is opinion.
function contextCases(){
 for(const sentence of ['Oscar hides the key under the floor.','Оскар Шиндлер открывает фабрику.','Воры крадут шедевр из музея.','The thieves plan to steal a masterpiece from the museum.','The village is bombed at dawn.','Кассирша чинит кассовый аппарат.','Долгие сборы задерживают отъезд.','Ведущий спасает рейтинг своего шоу.','Он самый популярный парень в школе.','Учёный мечтает получить Нобелевскую премию.','The killer follows a predictable pattern.','Курьер ездит предсказуемым маршрутом.'])assert.equal(withoutPublicOpinion(sentence),sentence);
 for(const sentence of ['Vote average: 7.9.','A 4.2 average on the platform.','It has a score of 74 based on 30 reviews.','It was a hit with critics.','It was a disappointment commercially.','Фильм получил высокие оценки.','Отзывы критиков были преимущественно положительными.','Картина провалилась в прокате.',
  'The film won two Oscars.','It earned an Oscar nomination.','Фильм получил «Оскар».','Картину номинировали на премию «Оскар».','The film is a masterpiece.','Фильм стал настоящим шедевром.','The movie bombed.','Кассовые сборы составили 10 миллионов.','The plot is predictable.','Фильм получил низкий рейтинг.','Это самый популярный фильм года.'])assert.equal(withoutPublicOpinion(sentence),'',sentence);
}

function filterCases(){
 verdictCases();contextCases();
 const {paragraphs,unseen}=JSON.parse(fs.readFileSync(new URL('./fixtures/prediction-public-opinion.json',import.meta.url),'utf8'));
 for(const paragraph of paragraphs){
  const out=withoutPublicOpinion(paragraph.map(([,sentence])=>sentence).join(' '));
  for(const [kind,sentence] of paragraph)assert.equal(out.includes(sentence),kind==='keep',sentence);
 }
 // the honest measure: sentences the patterns were not written against (reported, not a promise)
 const removed=unseen.drop.filter(sentence=>!withoutPublicOpinion(sentence)).length,kept=unseen.keep.filter(sentence=>withoutPublicOpinion(sentence)).length;
 console.log('public-opinion filter, unseen sentences: removed '+removed+'/'+unseen.drop.length+', plot kept '+kept+'/'+unseen.keep.length);
 assert.equal(kept,unseen.keep.length);
 for(const [heading,sub] of [['Accolades','Box office'],['Сборы','Награды'],['Distinctions','Box-office'],['受賞','興行']])
  assert.equal(withoutPublicSections('Lead.\n\n== Plot ==\nHe runs.\n== '+heading+' ==\nA.\n=== '+sub+' ===\nB.\n== Cast ==\nC.'),'Lead.\n\n== Plot ==\nHe runs.\n== Cast ==\nC.',heading);
 assert.equal(withoutPublicSections('== Production ==\nShot.\n=== Box office ===\nA.\n=== Critical response ===\nB.'),'== Production ==\nShot.\n=== Critical response ===\nB.');
}

// AIR-1282 (E3b): a replay calls the model and nothing else, writes only the spend, and stops at the pause and the limit.
async function replayCases({env,run,sql,copy,count}){
 const saved={ai:env.AI,fetch:globalThis.fetch,db:env.DB},calls=[],writes=[];
 const items=n=>Array.from({length:n},(_,i)=>({key:'film:'+i+'#B',system:'system-'+i,user:'user-'+i}));
 const answer={predictedRating:3.8,probability4Plus:1.4};
 let reply=()=>JSON.stringify(answer);
 env.AI={websearch:async()=>{throw new Error('a replay never searches');},run:async(model,input)=>{calls.push({model,input});return {response:reply(input,model),usage:{prompt_tokens:1000,completion_tokens:500}};}};
 globalThis.fetch=async()=>{throw new Error('a replay never fetches');};
 env.DB={...saved.db,prepare:text=>{if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(text))writes.push(text);return saved.db.prepare(text);},batch:list=>saved.db.batch(list)};
 const tables=['film_prediction_version','prediction_run_manifest','film_prediction_research','film_tmdb_collection'],before=tables.map(count);
 const modelCalls=()=>Number(sql(copy,"SELECT COALESCE(SUM(calls),0) n FROM prediction_spend WHERE service='model'")[0].n);
 try{
  const spentBefore=modelCalls(),flash='@cf/deepseek-ai/deepseek-v4.1-flash-1214';
  const gemma=await run({replay:items(2),model:'gemma'});
  assert.deepEqual(gemma,{status:'done',mode:'shadow',model:'@cf/google/gemma-4-26b-a4b-it',results:[0,1].map(i=>({key:'film:'+i+'#B',predictedRating:4,probability4Plus:1,confidence:null}))});
  assert.deepEqual(calls[0].input.messages,[{role:'system',content:'system-0'},{role:'user',content:'user-0'}],'the saved prompt is sent as it is');
  assert.deepEqual([calls[0].input.temperature,calls[0].input.chat_template_kwargs,calls[0].input.max_completion_tokens],[0,{enable_thinking:false},1800]);
  assert.equal(modelCalls(),spentBefore+2);
  assert.ok(writes.length&&writes.every(text=>/prediction_spend/.test(text)),'only the spend is written: '+writes.join(';'));
  assert.deepEqual(tables.map(count),before);
  assert.ok(!JSON.stringify(gemma).includes('user-0'),'no prompt in the result');

  calls.length=0;reply=()=>JSON.stringify({...answer,confidence:'medium'});
  const other=await run({replay:items(1),model:'deepseek-v4.1-flash-1214'});
  assert.deepEqual([other.model,other.results[0].confidence],[flash,'medium']);
  assert.deepEqual([calls[0].model,calls[0].input.reasoning_effort,calls[0].input.temperature,calls[0].input.max_completion_tokens],[flash,'none',0,1800]);

  // the retry and parse handling of the prediction call: Gemma is asked once more, and an item without a rating or a p4 fails alone
  calls.length=0;reply=input=>input.messages[1].content==='user-0'?'no json':input.messages[1].content==='user-1'?JSON.stringify({predictedRating:3}):JSON.stringify(answer);
  const mixed=await run({replay:items(3),model:'gemma'});
  assert.deepEqual([mixed.status,mixed.results.map(row=>row.failed??row.predictedRating),calls.length],['done',['prediction_unreadable','prediction_unreadable',4],4]);
  env.AI.run=async()=>{throw new Error('down');};
  assert.deepEqual((await run({replay:items(4),model:'gemma'})).results.map(row=>row.failed),Array(4).fill('model_unavailable'));
  // a quota stops the instance; every item still has an answer
  env.AI.run=async()=>{throw new Error('429');};
  const quota=await run({replay:items(5),model:'gemma'});
  assert.deepEqual([quota.status,quota.reason,quota.results.map(row=>row.failed)],['stopped','quota',Array(5).fill('quota')]);

  // AIR-1282 (E2): `format:'json'` takes any JSON object and returns it with the model's text
  const facts={humor:{value:'irony',source:1}},text='Here: '+JSON.stringify(facts),choice=(content,finish_reason='stop')=>({choices:[{message:{content},finish_reason}],usage:{prompt_tokens:1000,completion_tokens:500}});
  const bytes=value=>new TextEncoder().encode(JSON.stringify(value)).length;
  env.AI.run=async(model,input)=>{calls.push({model,input});return choice(text);};calls.length=0;writes.length=0;
  assert.deepEqual((await run({replay:items(1),model:'gemma',format:'json'})).results,[{key:'film:0#B',answer:facts,raw:text}]);
  assert.deepEqual([calls.length,calls[0].input.max_completion_tokens],[1,1800]);
  assert.ok(writes.length&&writes.every(statement=>/prediction_spend/.test(statement)));
  await run({replay:items(1),model:'gemma',format:'json',maxTokens:4000});
  assert.equal(calls[1].input.max_completion_tokens,4000);
  // unreadable and cut-off answers keep their text
  env.AI.run=async(model,input)=>input.messages[1].content==='user-0'?choice('no json'):choice('{"humor":','length');
  assert.deepEqual((await run({replay:items(2),model:'gemma',format:'json'})).results,[{key:'film:0#B',failed:'answer_unreadable',raw:'no json'},{key:'film:1#B',failed:'answer_unreadable',raw:'{"humor":',finish:'truncated'}]);
  // the largest answers of a full instance stay within 1 MiB
  env.AI.run=async()=>choice(JSON.stringify({a:'ю'.repeat(9000)})+'ю"\n'.repeat(12000));
  const large=await run({replay:items(20),model:'gemma',format:'json'});
  assert.ok(large.results.every(row=>row.answer&&row.rawClipped&&bytes(row.raw)<=20000&&bytes(row.answer)<=20000));
  assert.ok(bytes(large)<1048576);
  env.AI.run=async()=>choice(JSON.stringify({a:'ю'.repeat(15000)}));
  assert.ok((await run({replay:items(2),model:'gemma',format:'json'})).results.every(row=>row.failed==='answer_too_large'&&!('answer' in row)&&row.rawClipped));

  env.AI.run=async()=>{calls.push(1);return {response:JSON.stringify(answer)};};calls.length=0;
  for(const extra of [{format:'text'},{maxTokens:2000},{format:'json',maxTokens:6001},{format:'json',maxTokens:0},{format:'json',maxTokens:'2000'}])
   assert.equal((await run({replay:items(1),model:'gemma',...extra})).reason,'invalid_replay_run',JSON.stringify(extra));
  for(const payload of [{replay:items(21),model:'gemma'},{replay:[],model:'gemma'},{replay:items(1),model:'@cf/zai-org/glm-5.3'},{replay:items(1),model:'toString'},{replay:[{key:'a',system:'s'}],model:'gemma'},{replay:[...items(1),...items(1)],model:'gemma'},{replay:items(1),model:'gemma',filmIds:['film:1']},{replay:items(1),model:'gemma',task:'collections'}])
   assert.equal((await run(payload)).reason,'invalid_replay_run',JSON.stringify(Object.keys(payload)));
  env.PREDICTION_EXECUTOR='on';
  assert.equal((await run({replay:items(1),model:'gemma'})).reason,'replay_is_shadow_only');
  delete env.PREDICTION_EXECUTOR;
  assert.deepEqual(await run({replay:items(1),model:'gemma'}),{status:'off'});
  env.PREDICTION_EXECUTOR='shadow';
  const paused=value=>sql(copy,"INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES ('predictions',"+value+",1,'2026-12-28T00:00:00.000Z','owner') ON CONFLICT (process) DO UPDATE SET paused="+value+",revision=revision+1");
  paused(1);
  assert.deepEqual(await run({replay:items(1),model:'gemma'}),{status:'paused',reason:'background_paused'});
  paused(0);
  const month=new Date().toISOString().slice(0,7),row="month='"+month+"' AND service='model'",micro=sql(copy,'SELECT micro_usd FROM prediction_spend WHERE '+row)[0].micro_usd;
  sql(copy,'UPDATE prediction_spend SET micro_usd=100000000 WHERE '+row);
  assert.deepEqual(await run({replay:items(1),model:'gemma'}),{status:'paused',reason:'spend_limit'});
  sql(copy,'UPDATE prediction_spend SET micro_usd='+micro+' WHERE '+row);
  assert.equal(calls.length,0,'nothing refused, paused or over the limit is paid');
 }finally{env.AI=saved.ai;env.DB=saved.db;globalThis.fetch=saved.fetch;env.PREDICTION_EXECUTOR='shadow';}
}

// AIR-1282: the normal path (`computeFilm`, what `on` runs). Public scores are planted in every external text and in the model's own facts; the
// owner's rating of the target sits in the profile. What is checked is the serialized prompts and everything kept from the facts.
async function onPromptCases({env,copy,sql,prompts}){
 const saved={ai:env.AI,fetch:globalThis.fetch},observation='Critics note that the lead actor underplays the keeper.';
 const dirty=planted+' 12 000 votes. 25 тысяч голосов.',kept='The crew plans a heist.';
 const strength='Every step of the plan pays off.',risk='The rival has no goal of its own.';
 const factsOf=content=>JSON.parse(content.split('\nФАКТЫ:\n')[1]);
 env.AI={
  websearch:async()=>Response.json({items:[{url:'https://example.test/a',title:'Target Film (2020) review | IMDb',description:kept+' '+dirty},{url:'https://example.test/b',title:'Target Film (2020)',description:dirty},{url:'https://example.test/c',title:'Bwana Devil (1952)',description:'A foreign page about lions.'}],metadata:{}}),
  run:async(model,input)=>{prompts.push(input.messages);return {response:JSON.stringify(input.messages[0].content.startsWith('Извлеки')
   ?{setup:'A heist. '+dirty,scenes:[observation,dirty],execution:{plot_engine:['strong',1,kept],payoff:['strong',1,'A quote that no source ever said.'],pace:['slow','wiki',observation],stakes:['high','own']},plotMechanics:[['heist','wiki','The keeper hides the lamp.'],['scam',1,'Nobody wrote this sentence.']],moodLabels:['напряжённый'],strengths:[[strength,1,kept],[dirty,1,kept],['Memory strength.','own','']],risks:[[risk,1,kept],[dirty,1,kept],['Encyclopedia risk.','wiki',observation]]}:{ratingBasis:'ok',probability4Plus:.6,predictedRating:4}),usage:{prompt_tokens:10,completion_tokens:10}};},
 };
 globalThis.fetch=async(input,init)=>{
  const url=String(input?.url??input);
  return url.startsWith('https://en.wikipedia.org/')?Response.json({query:{pages:[{extract:'The keeper hides the lamp. '+dirty+'\n== Box office ==\nIt made five dollars.\n== Reception ==\n'+observation}]}}):saved.fetch(input,init);
 };
 try{
  sql(copy,"DELETE FROM film_prediction_research WHERE film_id='film:1'");
  prompts.length=0;
  const film={filmId:'film--1',plan:'fingerprint_and_prediction',modelMetadata:{title:'Target Film',original:'Target Film',tmdbUri:'https://www.themoviedb.org/movie/1',year:2020,genres:['Drama'],synopsis:'A crew plans a heist. '+dirty}};
  const profile={body:{calibration:'Сознательные пропуски не являются оценкой.',hardSkips:['Сознательно пропускаю пытки.'],predictionInstruction:'Target Film 1.5. Пропуск не равен низкой оценке.',anchorFilms:[{title:'Target Film',rating:1.5,reason:'own'},{title:'Other anchor',rating:5,reason:'план'}]}};
  const out=await computeFilm(env,{film,profile,filmId:'film:1',write:true,now:()=>new Date().toISOString()});
  assert.ok(!out.failed,JSON.stringify(out));
  const [extraction,prediction]=prompts.map(messages=>messages[1].content);
  assert.ok(extraction.includes(kept)&&extraction.includes(observation)&&extraction.includes('The keeper hides the lamp.'),'concrete observations stay: '+extraction);
  const stored=sql(copy,"SELECT facts_json FROM film_prediction_research WHERE film_id='film:1'")[0].facts_json;
  for(const [name,text] of [['extraction',extraction],['prediction',prediction],['facts',stored],['item',JSON.stringify(out.item)]])for(const mark of [...PLANTED,'12 000 votes','25 тысяч голосов','It made five dollars'])assert.ok(!text.includes(mark),name+': '+mark);
  assert.ok(!stored.includes('example.test/b'),'an excerpt that was opinion only is not a source');
  for(const messages of prompts)assert.match(messages[0].content,/репутаци/);
  // a page about another Film never reaches the facts call; only proven claims, with their kind of source, reach the prediction
  assert.ok(!extraction.includes('lions')&&extraction.includes('[1] (рецензия)'),extraction);
  const sent=factsOf(prediction);
  assert.deepEqual([sent.execution.plot_engine,sent.execution.payoff,sent.execution.pace,sent.execution.stakes,sent.executionSources],['strong','unknown','unknown','unknown',{plot_engine:'рецензия'}]);
  assert.deepEqual([sent.plotMechanics,sent.mechanicSources],[['heist'],{heist:'википедия'}]);
  assert.ok(!stored.includes('no source ever said')&&!stored.includes(observation.slice(0,30)+'"'),'no quote is stored');
  assert.match(prompts[1][0].content,/не плюс и не минус/);
  // the target's own rating is nowhere in its prompt; the skip rules of the profile arrive as written and become no rating
  assert.ok(!prediction.includes('1.5')&&!prediction.includes('"rating":1.5'),prediction);
  for(const rule of ['Сознательные пропуски не являются оценкой.','Сознательно пропускаю пытки.','Пропуск не равен низкой оценке.','Other anchor'])assert.ok(prediction.includes(rule),rule);
  // AIR-1285: the strengths and risks of the facts reach the prediction call without the planted opinions
  assert.deepEqual([factsOf(prediction).strengths,factsOf(prediction).risks],[[strength],[risk]]);
  assert.match(prompts[1][0].content,/strengths и risks в фактах/);
  assert.ok(!JSON.stringify(out.item.assessment.sources).includes('model_knowledge'));
  // a recomputation reads the stored research: one model call, the reused fingerprint, the stored lists scrubbed again and an empty one left out
  sql(copy,"UPDATE film_prediction_research SET facts_json=json_set(facts_json,'$.strengths',json_array('"+strength+"','IMDb 7.9/10'),'$.risks',json_array()) WHERE film_id='film:1'");
  prompts.length=0;
  const again=await computeFilm(env,{film:{...film,plan:'prediction_only',fingerprint:out.item.fingerprint},profile,filmId:'film:1',write:true,now:()=>new Date().toISOString()});
  assert.ok(!again.failed&&!again.item.fingerprint,JSON.stringify(again));
  assert.equal(prompts.length,1,'no facts call');
  assert.deepEqual([factsOf(prompts[0][1].content).strengths,'risks' in factsOf(prompts[0][1].content)],[[strength],false]);
  // an older, reused fingerprint does not bring its unproven values into the request
  const old=await computeFilm(env,{film:{...film,plan:'prediction_only',fingerprint:{confidence:'high',execution:{ending_quality:'strong'},plotMechanics:['siege']}},profile,filmId:'film:1',write:false,now:()=>new Date().toISOString()});
  assert.ok(!old.failed);
  assert.deepEqual([factsOf(prompts[1][1].content).execution.ending_quality,factsOf(prompts[1][1].content).plotMechanics],['unknown',['heist']]);
  assert.ok(!prompts[0][1].content.includes('1.5'),'the target rating stays out');
 }finally{env.AI=saved.ai;globalThis.fetch=saved.fetch;}
}

// The values the first prompt version showed as examples, which Gemma copied into saved predictions.
const ECHO={predictedRating:4,probability4Plus:.5,ratingBasis:'до 3',probability4PlusBasis:'',matchSignals:['до 3','до 4.5','2-4','4',''],mainRisk:'до 3',moodLabels:['2-4','3-4','2-4 по-русски'],
 tasteSignals:[{direction:'supports|against|neutral',signal:'до 3'},{direction:'supports',signal:'2-4'}],risks:[{risk:'до 2',severity:'low'}],uncertainties:['до 2']};
const ECHO_FACTS={setup:'',goals:'unknown',events:['до 6'],scenes:['до 4'],ending:'unknown',tone:'',plotMechanics:[['0-4 из: heist,scam','источник']],execution:{pace:['slow|medium|fast','источник']},
 moodLabels:['2-4 по-русски'],strengths:['до 3'],risks:['unknown'],confidence:'low|medium|high'};
function placeholderCases(){
 const facts=cleanFacts(ECHO_FACTS),metadata={synopsis:'A heist.'},sources={wiki:null,wikiChars:0,web:[],webChars:0};
 for(const key of ['events','scenes','moodLabels','strengths','risks'])assert.deepEqual(facts[key],[],key);
 assert.deepEqual([facts.goals,facts.ending,facts.plotMechanics],['','',[]]);
 const {prediction,assessment}=buildPrediction(ECHO,{facts,sources,confidence:'low',model:'m',metadata});
 assert.deepEqual([prediction.matchSignals,prediction.mainRisk,prediction.moodLabels],[[],null,['без ярлыка','не определено']]);
 assert.deepEqual([assessment.tasteSignals,assessment.risks,assessment.uncertainties],[[],[],[]]);
 assert.notEqual(assessment.ratingBasis,'до 3');
 const real=['До финала план держится на расчёте','Две-три линии сходятся в развязке'];
 assert.deepEqual(buildPrediction({...ECHO,matchSignals:real},{facts,sources,confidence:'low',model:'m',metadata}).prediction.matchSignals,real,'ordinary text stays');
 const moodsOf=labels=>buildPrediction({...ECHO,moodLabels:labels},{facts:{...facts,moodLabels:['напряженная','мрачность']},sources,confidence:'low',model:'m',metadata}).prediction.moodLabels;
 assert.deepEqual(moodsOf(['напряжённый','напряженный','Напряжение','мрачный']),['напряжённый','мрачный'],'one mood per ё/е and word form');
 for(const system of [FACTS_SYSTEM,PREDICT_SYSTEM])assert.match(system,/без английских слов/);
 for(const [system,pattern] of [[FACTS_SYSTEM,/до \d|2-4|0-4|\{"setup"|"источник"\]/],[PREDICT_SYSTEM,/до \d|2-4|\{"ratingBasis"|0\.0/],[ARM_FACTS_SYSTEM,/до \d|2-4|"источник"\]/]])assert.doesNotMatch(system,pattern);
}

// The documented shape of env.AI.websearch is {items,metadata}; reading `results` once discarded every paid search.
async function searchCases(){
 const answer=body=>({websearch:async()=>Response.json(body)}),film={title:'A',year:2000};
 const item={url:'https://example.test/a',title:'A',description:'The crew plans a heist.'};
 assert.deepEqual(await searchWeb(answer({items:[item],metadata:{}}),film),[{url:item.url,title:'A',text:item.description}]);
 const warnings=[],real=console.warn;console.warn=line=>warnings.push(JSON.parse(line));
 try{
  await assert.rejects(searchWeb(answer({results:[item]}),film),{name:'SourceStop',reason:'api_error'},'an unknown shape is an outage, not an empty result');
  assert.deepEqual(await searchWeb(answer({items:[{url:item.url,title:'A'}],metadata:{}}),film),[]);
 }finally{console.warn=real;}
 assert.deepEqual(warnings.map(row=>[row.event,row.reason]),[['prediction_search_empty','unknown_shape'],['prediction_search_empty','no_text']]);
}

// AIR-1280/AIR-1281: every claim names what it really rests on, and the optional genre dimensions do not move confidence.
function provenanceCases(){
 assert.equal(Object.keys(DIMENSIONS).length,21);assert.equal(Object.keys(GENRE_DIMENSIONS).length,8);
 const metadata={title:'A',synopsis:'A crew plans a heist.'},wiki='https://en.wikipedia.org/wiki/A',web='https://example.test/a';
 const sources={wiki,wikiChars:12000,wikiPartial:true,web:[web],webChars:100};
 // the quote check: the words must be in the named source, whatever the case, spacing, ё or quote marks; quality needs a review
 const texts={wiki:'The crew robs the «Grand»  vault at night.',meta:metadata.synopsis,1:'Ёлка: the finale feels “earned and clever”.',2:'A plot summary of the vault job.'},reviews=new Set([1]);
 const checked=verifyFacts({events:['e'],ending:'x',execution:{pace:['slow',1,'елка: THE finale   feels "earned and clever"...'],payoff:['strong',1,'the finale is a complete mess'],plot_engine:['strong','wiki','the crew robs the Grand vault'],stakes:['high',2,'A plot summary of the vault'],ending_quality:['strong','own','from memory of the film'],decision_logic:['strong',1,'the'],problem_solving:['strong',1]},
  plotMechanics:[['heist','wiki','robs the Grand vault at night'],['siege','meta','a crew plans a heist'],['mystery',2,'no such words here']],strengths:[['s',1,'earned and clever'],['w','wiki','robs the Grand vault'],'bare'],risks:[['r',2,'plot summary of the vault']]},{texts,reviews});
 assert.deepEqual([checked.execution,checked.plotMechanics,checked.strengths,checked.risks,checked.ending],[{pace:['slow',1]},[['heist','wiki'],['siege','meta']],['s'],[],'x']);
 const told={events:['e'],scenes:['s'],ending:'x',setup:'y',goals:'g',tone:'t',moodLabels:['m']},of2=facts=>['events','scenes','ending','setup','goals','tone','moodLabels'].map(key=>facts[key]);
 assert.deepEqual(of2(verifyFacts(told,{texts:{meta:metadata.synopsis},reviews:new Set()})),[[],[],'','y','g','t',['m']],'a synopsis alone tells no course of the Film');
 assert.deepEqual(of2(verifyFacts(told,{texts:{meta:'',wiki:''},reviews:new Set()})),[[],[],'','','','',[]],'with nothing read nothing is told');
 // whole words, three at least; the `[1]` form; accents, soft hyphens and zero-width characters; text without spaces
 const one=(text,quote,source=1)=>'pace' in verifyFacts({execution:{pace:['slow',source,quote]}},{texts:{1:text},reviews:new Set([1])}).execution;
 assert.deepEqual([one('The crew plans a heist.','crew plans a hei'),one('The screw plans a heist.','crew plans a heist'),one('A wonderful, unforgettable film.','wonderful, unforgettable'),one('The crew plans a heist.','plans a heist','[1]'),
  one('The cre\u00ADw pla\u200Bns a heist at the cafe´.','crew plans a heist at the cafe'),one('この映画の結末は本当に見事だった。','結末は本当に見事だった'),one('この映画の結末は本当に見事だった。','結末は見事')],[false,false,false,true,true,true,false]);
 assert.deepEqual(verifyFacts({aspects:{action:['seen',1,'the crew plans'],humor:['memory',1,'not in this text'],finale:['bare',1]}},{texts:{1:'The crew plans a heist.'},reviews:new Set()}).aspects,{action:['seen',1],humor:['memory',null],finale:['bare',null]});
 // the asked named keys, and the other spellings that still say which part is the claim, the source and the quote; the checks are the same
 const said='The heroes think on their feet.',read={texts:{1:said+' The pacing never lets up.',2:'A plot summary only.',wiki:'The crew robs the vault at night.'},reviews:new Set([1])};
 const value=(entry,key='decision_logic')=>verifyFacts({execution:{[key]:entry}},read).execution[key]?.join(' ')??null;
 assert.deepEqual([{value:'strong',source:1,quote:said},{value:'strong',number:'1',citation:said},{strong:['1',said]},{strong:'1, рецензия, '+said},{strong:'1','рецензия':'1',cit:said},
  {strong:'1','1':'рецензия',quote:said},{strong:[said,'1',said]},['strong','1 (рецензия)',said]].map(entry=>value(entry)),Array(8).fill('strong 1'));
 assert.deepEqual(['strong',{unknown:''},{value:'unknown',number:null,citation:''},{strong:'unknown'},{value:'strong',source:2,quote:'A plot summary only'},{value:'strong',source:1,quote:'nobody ever wrote this'},
  {strong:['1',said],weak:['1',said]},{strong:'1'}].map(entry=>value(entry)),Array(8).fill(null),'a bare word, a plot page, an unwritten quote or two values prove nothing');
 const shaped=verifyFacts({plotMechanics:['heist','wiki','robs the vault at night'],strengths:[{name:'wits',source:'1',citation:said},['pace','1, рецензия, the pacing never lets up'],['drive','1','The pacing never lets up','1'],'bare'],
  risks:{'конкретная слабая сторона':'slack','номер выдержки':1,'цитата':'the pacing never lets up'},aspects:{action:{text:'seen',source:1,quote:said},humor:{text:''}}},read);
 assert.deepEqual([shaped.plotMechanics,shaped.strengths,shaped.risks,shaped.aspects],[[['heist','wiki']],['wits','pace','drive'],['slack'],{action:['seen',1],humor:['',null]}]);
 // no claim borrows the quote or the proof of another
 const other='the pacing never lets up',made='nobody wrote this';
 assert.deepEqual([['A unproven','1',made,'B proven','1',other],['1, '+made,'1, '+other],[{text:'x',source:1,quote:made,note:other}],[['x','1',made,other]],['1']].map(strengths=>verifyFacts({strengths},read).strengths),[[],[],[],[],[]]);
 assert.deepEqual([['slow','1',made,'fast','1',other],{value:'slow',fast:['1',other]},{value:'slow',source:1,quote:made,note:other},{value:'slow',source:1,quote:[made,other]},{slow:['1',made],source:'2'}].map(entry=>value(entry,'pace')),Array(5).fill(null));
 assert.deepEqual([value({value:'slow',source:1,quote:'1, '+other},'pace'),value({mixed:['1',said]},'protagonist_competence'),value({medium:['1',said]},'protagonist_competence')],[null,'mixed 1','medium 1'],'a quote key is read as it stands; a synonym may be the key');
 // «unknown» or nothing for a whole field is an answer with nothing proven, not an unreadable one
 for(const answer of [{setup:'y',execution:'unknown',strengths:'unknown',risks:'unknown',plotMechanics:'unknown',events:'unknown',aspects:'unknown'},{setup:'y'}]){
  assert.ok(usableFacts(answer));const none=verifyFacts(answer,read),clean=cleanFacts(none);
  assert.deepEqual([clean.execution,clean.plotMechanics,clean.strengths,clean.risks,clean.events,none.aspects],[{},[],[],[],[],undefined]);
 }
 assert.deepEqual([null,{},{answer:'no'},{execution:'strong',setup:'y'},{execution:'unknown'}].map(usableFacts),Array(5).fill(false));
 assert.deepEqual(verifyFacts({plotMechanics:['heist','siege'],strengths:['a plain strength','another one']},read).strengths,[]);
 assert.deepEqual(parseAnswer('x {"execution":{"pace":{"unknown","unknown"}},"setup":"a {b}"} y'),{execution:{pace:['unknown','unknown']},setup:'a {b}'});
 const japanese={original:'七人の侍',year:1954},page=(name,text,url='https://example.test/x')=>({url,name,text});
 assert.ok(relevantPage(page('映画「七人の侍」の感想','黒澤監督の1954年の作品。'),japanese),'a title inside running text');
 assert.ok(!relevantPage(page('映画の感想','1954年の作品。'),japanese));
 const target={title:'Kill Command',year:2016},is=(name,text,url)=>reviewPage(page(name,text,url),target);
 assert.deepEqual([is('Kill Command (2016) review','The action drags.'),is('Kill Command (2016)','In my opinion the action drags.'),is('Kill Command (2016)','A unit fights a machine.'),
  is('Kill Command (2016) review','Watch Kill Command online free in HD.'),is('Kill Command 2016 смотреть онлайн','Отзывы зрителей.'),
  is('Kill Command (2016) preview','The action drags.'),is('Kill Command (2016) review','The crew download the enemy plans.'),is('Kill Command (2016) review','Download the full movie.'),
  is('Kill Command (2016) Filmkritik','The action drags.')],[true,true,false,false,false,false,true,false,true]);
 // the title is the subject of the result title or of the address, not a piece of another title or of a name
 const harbor={title:'Harbor',year:2018},about=(name,path='x',text='Released in 2018.')=>relevantPage(page(name,text,'https://example.test/'+path),harbor);
 assert.deepEqual(['Harbor (2018) review','Review: Harbor | Film Desk','Movie review of Harbor','Harbor - Film Desk','Harbor 2018, a quiet thriller','[6/10] Harbor'].map(name=>about(name)),Array(6).fill(true));
 assert.deepEqual(['Harbor II review','Harbor 2 - Film Desk','Harbor: Chapter Two review','Harbor: The Return - Film Review','Review: Close Harbor Brandt tells it softly','My year 2018 | Harbor Brandt',
  'A House Is Not a Harbor (2018)','Sweet Harbor: February 2018','Harbor School Journal 2018'].map(name=>about(name)),Array(9).fill(false));
 assert.deepEqual([about('Quiet water','2019/harbor-review-cast/'),about('Quiet water','reviews/harbor-2018'),about('Quiet water','film-review-harbor-the-return'),about('Harbor: The Return','reviews/harbor')],[true,true,false,false]);
 assert.deepEqual(['Harbor: A Review','Harbor: A Retrospective Review','Harbor a review','Harbor thriller review','Review of the thriller Harbor','Рецензия на триллер Harbor'].map(name=>about(name)),Array(6).fill(true));
 assert.deepEqual(['Harbor: A Return Review','Harbor: The Movie','Harbor 2: A Review','Harbor thriller 2 review','The Harbor Brandt Review','Рецензия на триллер Harbor 2'].map(name=>about(name)),Array(6).fill(false));
 // stored titles of unspaced scripts are normalised like the page text: dakuten, Hangul, full-width
 for(const title of ['がらすの庭','ガラスの庭','바다의 정원','ＡＢの庭','สวนแก้ว']){
  const film={original:title,year:2018},found=name=>relevantPage(page(name,'2018.'),film);
  assert.deepEqual([found('「'+title+'」の感想'),found(title.normalize('NFKC')+' 리뷰'),found(title+'２ の感想'),found('別の映画の感想')],[true,true,false,false],title);
 }
 assert.ok(!relevantPage(page('한 리뷰','2018.'),{original:'하',year:2018})&&!relevantPage(page('바단 리뷰','2018.'),{original:'바다',year:2018}),'a syllable is not the start of another one');
 const execution=Object.fromEntries(Object.keys(GENERAL_DIMENSIONS).map(key=>[key,['unknown',1]]));
 Object.assign(execution,{plot_engine:['strong','wiki'],pace:['slow',1],stakes:['high','own'],payoff:['strong','meta'],ending_quality:['strong',9],
  action_readability:['high',1],hero_vulnerability:['unknown',1],comedy_gross_out:['not_applicable',1]});
 const facts=cleanFacts({plotMechanics:[['heist','meta'],['scam','own'],['mystery','wiki'],['nope','wiki']],execution,moodLabels:[]}),built=buildFingerprint(facts,sources,metadata);
 const of=items=>[items[0].basis,items[0].refs[0]],claim=key=>of(built.evidence.execution[key]);
 assert.deepEqual(Object.entries(built.evidence.plotMechanics).map(([key,items])=>[key,...of(items)]),[['heist','metadata','metadata:synopsis'],['mystery','web_research',wiki]]);
 assert.deepEqual([claim('plot_engine'),claim('pace')],[['web_research',wiki],['web_research',web]]);
 assert.deepEqual([built.execution.stakes,built.execution.ending_quality,built.execution.payoff,built.execution.action_readability],['unknown','unknown','unknown','strong'],'no source, no value; metadata proves no execution quality; a genre value is normalised');
 assert.ok(!JSON.stringify(built).includes('model_knowledge'));
 assert.ok(!('hero_vulnerability' in built.execution)&&!('comedy_gross_out' in built.execution),'a genre dimension without a value is omitted');
 const known=Object.fromEntries(Object.keys(GENERAL_DIMENSIONS).map((key,at)=>[key,at<4?['unknown',1]:[GENERAL_DIMENSIONS[key][1],1]]));
 assert.equal(buildFingerprint({execution:known},sources,metadata).confidence,'high','absent genre dimensions are not unknowns');
 assert.equal(buildFingerprint({execution:Object.fromEntries(Object.entries(known).map(([key,[value]])=>[key,[value,'own']]))},sources,metadata).confidence,'low','claims without a source are unknown');
 const answer={predictedRating:4,probability4Plus:.5},access=extra=>buildPrediction(answer,{facts,sources:{...sources,...extra},confidence:'low',model:'m',metadata}).assessment.sources.map(source=>[source.kind,source.access??null]);
 assert.deepEqual(access({}),[['metadata',null],['web_research','partial_text'],['web_research','search_snippet']]);
 assert.deepEqual(access({wikiPartial:false})[1],['web_research','full_text']);
 // ADR 0324: the executor builds schema 2 and keeps the three new mechanics
 const next=buildFingerprint(cleanFacts({plotMechanics:[['world_discovery','wiki'],['causal_mosaic','wiki'],['hidden_design',1]],execution}),sources,metadata);
 assert.deepEqual([next.fingerprintSchemaVersion,next.plotMechanics,Object.keys(next.evidence.plotMechanics)],[2,['world_discovery','causal_mosaic','hidden_design'],['world_discovery','causal_mosaic','hidden_design']]);
 const empty=buildFingerprint({execution:{}},sources,metadata);
 assert.deepEqual([empty.evidence,empty.sourceBasis,empty.confidence],[undefined,'web_research','low']);
 const long=n=>'https://example.test/'+n+'x'.repeat(470),all=Object.fromEntries(Object.entries(DIMENSIONS).map(([key,values])=>[key,[values[0],1]]));
 const big=buildFingerprint({execution:all,plotMechanics:[['heist',1],['scam',1],['mystery',1],['siege',1]],strengths:Array(3).fill('s'.repeat(300)),risks:Array(3).fill('r'.repeat(300))},{wiki:null,wikiChars:0,web:[long(1)],webChars:5000},metadata);
 assert.ok(JSON.stringify(big).length<12000,String(JSON.stringify(big).length));
}

export async function executorCase({file,profileHash}){
 // the target's own anchor is dropped however it is written; stored facts keep only known, clipped fields
 const anchors=['Ёлки (2010)','ELKI','Die Hard / Крепкий орешек','Other','Same id'].map(title=>({title,rating:5,...(title==='Same id'?{filmId:'film:1'}:{})}));
 assert.deepEqual(withoutTarget(anchors,{title:'Елки',original:'Elki'},'film:1').map(a=>a.title),['Die Hard / Крепкий орешек','Other']);
 assert.deepEqual(withoutTarget(anchors,{title:'Крепкий орешек'},'film:2').map(a=>a.title),['Ёлки (2010)','ELKI','Other','Same id']);
 const huge=cleanFacts({setup:'x'.repeat(50000),events:Array(99).fill('y'.repeat(9000)),secret:'raw',execution:{pace:['fast',1],junk:['z']}});
 assert.ok(!('secret' in huge)&&!('junk' in huge.execution)&&JSON.stringify(huge).length<8000);
 await searchCases();await pageCases();
 placeholderCases();
 provenanceCases();
 const copy=file+'.executor';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({env,tool})=>{
  readyFilms(copy);
  const {runPredictionExecutorWorkflow}=await import(pathToFileURL(workerBundle().index).href);
  const step={do:async(name,config,work)=>work()},waits=[];
  const prompts=[];let searches=0,creditsEmpty=false;
  const facts={setup:'A heist',goals:'Steal',events:['plan'],scenes:['vault'],ending:'They escape',tone:'tense',plotMechanics:[['heist',1,QUOTE],['not_a_mechanic',1,QUOTE]],
   execution:{plot_engine:['strong',1,QUOTE],decision_logic:['medium',1,QUOTE],opposition_competence:['none',1,QUOTE],pace:['nonsense',1,QUOTE],stakes:['high','own'],action_readability:['strong',1,QUOTE],horror_rule_consistency:['weak','meta']},moodLabels:['напряжённый'],strengths:[['план',1,QUOTE]],risks:[],confidence:'high'};
  const prediction={ratingBasis:'Хороший план',probability4PlusBasis:'Вероятно',probability4Plus:1.4,predictedRating:3.8,matchSignals:['heist'],mainRisk:'',moodLabels:[],tasteSignals:[{direction:'supports',signal:'план'}],risks:[],uncertainties:[]};
  env.AI={
   websearch:async({query})=>{searches++;if(creditsEmpty)return new Response('',{status:402});const [,name,year]=/^(.*?) ?(\d{4})? film plot ending review$/.exec(query)??[null,query];return Response.json({items:[{url:'https://example.test/a',title:name+' ('+year+') review',description:QUOTE}],metadata:{query:'q'}});},
   run:async(model,input)=>{prompts.push(input.messages);return {response:JSON.stringify(input.messages[0].content.startsWith('Извлеки')?facts:prediction),usage:{prompt_tokens:1000,completion_tokens:500}};},
  };
  env.TMDB_API_READ_ACCESS_TOKEN='test';
  const realFetch=globalThis.fetch,agents=[];let keywords=[];
  globalThis.fetch=async(input,init)=>{
   const url=String(input?.url??input);
   if(url.startsWith('https://api.themoviedb.org/3/movie/'))return Response.json({belongs_to_collection:{id:7},external_ids:{wikidata_id:'Q1'},original_language:'en',keywords:{keywords}});
   if(url.startsWith('https://www.wikidata.org/')){agents.push(init.headers['User-Agent']);return Response.json({entities:{Q1:{sitelinks:{enwiki:{title:'Some Film'}}}}});}
   if(url.startsWith('https://en.wikipedia.org/'))return Response.json({query:{pages:[{extract:'Plot. '.repeat(700)}]}});
   return realFetch(input,init);
  };
  try{
   // the owner's own rating of the target is never an example: the target (1.5) and another Film (4.5) are both rated
   for(const [filmId,value] of [['film:1',1.5],['film:2',4.5]])sql(copy,`INSERT OR REPLACE INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${filmId}','rating',${value},'2026-12-01T00:00:00.000Z','owner','seed','${'b'.repeat(64)}',1,'2026-12-01T00:00:00.000Z')`);
   const listed=await readExamples(env,'film:1',['film:1','film:2']),open=await readExamples(env,'film:1',[],50);
   assert.deepEqual(listed.series.map(row=>row.rating),[4.5],'the target is excluded even when listed in its series');
   assert.ok(open.similar.some(row=>row.rating===4.5),'another rated Film of the genre is an example');
   for(const row of [...listed.series,...listed.similar,...open.similar])assert.notEqual(row.rating,1.5,'the target rating is never an input');
   const count=table=>Number(sql(copy,'SELECT COUNT(*) n FROM '+table)[0].n),run=payload=>runPredictionExecutorWorkflow(env,payload,step);
   const versions=count('film_prediction_version'),manifests=count('prediction_run_manifest');
   assert.deepEqual(await run({}),{status:'off'},'absent variable');
   env.PREDICTION_EXECUTOR='true';assert.deepEqual(await run({}),{status:'off'},'only shadow and on enable');
   assert.equal(prompts.length+searches,0);

   env.PREDICTION_EXECUTOR='shadow';
   const shadow=await run({size:3});
   assert.equal(shadow.status,'done',JSON.stringify(shadow));
   assert.equal(shadow.results.length,3,JSON.stringify(shadow));
   for(const result of shadow.results){assert.deepEqual([result.failed,result.issues],[null,[]],JSON.stringify(result));assert.deepEqual([result.prediction.predictedRating,result.prediction.probability4Plus],[4,1]);}
   assert.deepEqual(['film_prediction_version','prediction_run_manifest','film_prediction_research','film_tmdb_collection'].map(count),[versions,manifests,0,0],'a shadow run writes no prediction, run, research or series');
   const spent=sql(copy,'SELECT service,calls FROM prediction_spend ORDER BY service').map(row=>[row.service,Number(row.calls)]);
   assert.deepEqual(spent,[['model',6],['search',3]],'what a shadow run costs is recorded');
   assert.ok(agents.length&&agents.every(agent=>agent.includes('github.com/vladimino/iptv-watchlist')&&!agent.includes('@')),'a generic User-Agent');
   // a shadow run can skip the first Films of the queue; an offset outside the bound is ignored
   const ids=async payload=>(await run(payload)).results.map(result=>result.filmId),first=await ids({size:1});
   assert.deepEqual(await ids({size:1,offset:1}),[shadow.results[1].filmId]);
   assert.deepEqual(await ids({size:1,offset:81}),first);
   assert.ok(!prompts.some(messages=>/predictedRating":3\b/.test(messages[1].content)),'no stored prediction of the target in the prompt');
   // black and white comes from the TMDB keyword only; without it nothing is said about colour
   const predictInput=async marked=>{keywords=marked;prompts.length=0;await run({size:1});return prompts.find(messages=>!messages[0].content.startsWith('Извлеки'))[1].content;};
   assert.match(await predictInput([{name:'black and white'}]),/"color":"чёрно-белый"/);
   for(const other of [[],[{name:'black market'},{name:'color'}]])assert.doesNotMatch(await predictInput(other),/"color"/);

   // named Films: exactly those, also with a current prediction; unknown ones are reported, nothing is written
   const before=['film_prediction_version','prediction_run_manifest','film_prediction_research'].map(count);
   const predicted=sql(copy,'SELECT film_id FROM film_prediction_pointer WHERE state=\'present\' AND film_id<>? LIMIT 1'.replace('?','\''+shadow.results[1].filmId.replace('--',':')+'\''))[0].film_id.replace(':','--');
   keywords=[{name:'black and white'}];
   const named=await run({filmIds:[shadow.results[1].filmId,predicted,'film:999999']});
   assert.equal(named.status,'done',JSON.stringify(named));
   assert.deepEqual(named.results.map(result=>result.filmId),['film--999999',shadow.results[1].filmId,predicted],JSON.stringify(named));
   assert.equal(named.results[0].failed,'input_unavailable');
   for(const result of named.results.slice(1)){assert.deepEqual(Object.keys(result),['filmId','title','failed','rating','p4','basis','webChars','color']);assert.deepEqual([result.failed,result.rating,result.p4,result.color],[null,4,1,'чёрно-белый'],JSON.stringify(result));assert.ok(result.webChars>0&&result.title);}
   assert.deepEqual(['film_prediction_version','prediction_run_manifest','film_prediction_research'].map(count),before);
   assert.equal((await run({filmIds:Array(21).fill('film:1')})).reason,'invalid_film_ids');
   // AIR-1282 (E3b): replay of saved prompts in shadow
   await replayCases({env,run,sql,copy,count});
   // AIR-1282: the research arms of a named shadow run. Public scores are planted in every external text and in the model's own facts.
   await armCases({env,run,prompts,predicted,count});
   // compared models: listed ones only, each on the same prompt as the executor model
   prompts.length=0;
   const compared=(await run({filmIds:[predicted],compareModels:['@cf/zai-org/glm-5.3','@cf/unknown/model']})).results[0].compared;
   assert.deepEqual(compared,{'@cf/zai-org/glm-5.3':{rating:4,p4:1}});
   const arms=prompts.filter(messages=>!messages[0].content.startsWith('Извлеки'));
   assert.deepEqual([arms.length,arms[0][1].content===arms[1][1].content],[2,true]);
   // a comparison that fails is named and keeps the executor result
   const model1=env.AI.run;
   env.AI.run=async(model,input)=>{if(model==='@cf/zai-org/glm-5.3'){assert.deepEqual([input.reasoning_effort,input.max_completion_tokens],['low',8000]);throw new Error('down');}return model1(model,input);};
   const down=(await run({filmIds:[predicted],compareModels:['@cf/zai-org/glm-5.3']})).results[0];
   env.AI.run=model1;
   assert.deepEqual([down.failed,down.rating,down.compared['@cf/zai-org/glm-5.3']],[null,4,{failed:'model_unavailable'}]);
   // a draft profile is asked beside the published one, on the same facts, with the target scrubbed from it too
   prompts.length=0;
   const drafted=(await run({filmIds:[predicted],draftProfile:{calibration:'черновик-v4'}})).results[0].compared;
   assert.deepEqual(Object.keys(drafted),['@cf/google/gemma-4-26b-a4b-it#draft']);
   assert.deepEqual(prompts.filter(messages=>!messages[0].content.startsWith('Извлеки')).map(messages=>messages[1].content.includes('черновик-v4')),[false,true]);
   keywords=[];

   // the owner's opinion of the target is removed from every part of the profile; other Films and rule words stay
   const profile={predictionInstruction:'Контрасты: Black Dog 4.0 и Money Train 3.5. Trespass 3.0. Правило heist важно; Toy Story 2=4.0.',positive:['Black Dog','сильный heist'],anchorFilms:[{title:'Other',reason:'лучше, чем Black Dog. Хорош темп.'}]};
   assert.deepEqual(scrubTarget(profile,['Black Dog','Чёрный пёс','Heist']),{predictionInstruction:'Money Train 3.5. Trespass 3.0. Правило heist важно; Toy Story 2=4.0.',positive:['сильный heist'],anchorFilms:[{title:'Other',reason:'Хорош темп.'}]});
   assert.deepEqual(scrubTarget(profile,['Unrelated']),profile);
   const left=(text,name)=>scrubTarget({text},[name]).text;
   for(const [text,name] of [['Mr. Nobody 4.0','Mr. Nobody'],['Dr. Strangelove: 4.5','Dr. Strangelove'],['Как в «Схватке»: 4.5','Схватка'],['BLACK DOG 4.0','Black Dog'],['Ocean’s Eleven 4.5','Ocean\'s Eleven'],['Mission: Impossible - Fallout 4.0','Mission: Impossible – Fallout'],['M 5.0','M'],['Alien: 4.0','Alien'],['Black Dog: Отличный финал, 4.5.','Black Dog'],['Схватка: Моя оценка 4.5','Схватка'],['Black Dog, по-моему, 4.0, а Ronin 3.0.','Black Dog'],['Black Dog — слабый финал и оценка 2.5, Ronin 3.0.','Black Dog'],['Чёрного пса 4.0','Чёрный пёс'],['Крёстного отца ставлю 5.0','Крёстный отец'],['После Дня сурка 4.5','День сурка'],['Black Dog 5 из 5.','Black Dog'],['Black Dog 4/5.','Black Dog'],['Острова проклятых 4.5','Остров проклятых'],['Гнева 4.0','Гнев']])assert.equal(left(text,name),'',text);
   for(const [text,name] of [['Toy Story 2=4.0.','Toy Story'],['Уровень M важен.','M'],['Здесь игра актёров важна.','Игра']])assert.equal(left(text,name),text,text);
   assert.equal(left('Money Train 3.5 и Black Dog 4.0.','Black Dog'),'Money Train 3.5 и');
   assert.deepEqual(scrubTarget({ratings:{'Black Dog':4,Other:3},anchorFilms:[{title:'Black Dog',rating:4},{title:'Alien: Covenant',rating:3}],hardSkips:['Глупые решения. Как в Black Dog.']},['Black Dog']),{ratings:{Other:3},anchorFilms:[{title:'Alien: Covenant',rating:3}],hardSkips:['Глупые решения.']});

   // a reused fingerprint keeps its own confidence, not the one of this run's research
   for(const confidence of ['high','medium']){
    const reused=await computeFilm(env,{film:{filmId:'film--1',plan:'prediction_only',fingerprint:{confidence,execution:{},plotMechanics:[]},modelMetadata:{title:'A',synopsis:'A heist.'}},profile:{body:{}},filmId:'film:1',write:false,now:()=>new Date().toISOString()});
    assert.deepEqual([reused.item.prediction.confidence,'fingerprint' in reused.item],[confidence,false]);
   }

   await onPromptCases({env,copy,sql,prompts});

   // a model that only echoes placeholders still yields an item the submit validators accept (empty lists), so nothing is retried and paid again;
   // placeholders in already stored research never reach the next call
   const honest=env.AI.run;
   env.AI.run=async(model,input)=>{prompts.push(input.messages);return {response:JSON.stringify(input.messages[0].content.startsWith('Извлеки')?ECHO_FACTS:ECHO),usage:{prompt_tokens:10,completion_tokens:10}};};
   for(const result of (await run({size:3})).results)assert.deepEqual([result.failed,result.issues,result.prediction.matchSignals],[null,[],[]],JSON.stringify(result));
   sql(copy,"UPDATE film_prediction_research SET facts_json=json_set(facts_json,'$.events',json_array('до 6'),'$.scenes',json_array('до 4')) WHERE film_id='film:1'");
   prompts.length=0;
   await computeFilm(env,{film:{filmId:'film--1',plan:'fingerprint_and_prediction',modelMetadata:{title:'Target Film',original:'Target Film',tmdbUri:'https://www.themoviedb.org/movie/1',year:2020,genres:['Drama'],synopsis:'A crew plans a heist. '}},profile:{body:{}},filmId:'film:1',write:true,now:()=>new Date().toISOString()});
   for(const messages of prompts)assert.doesNotMatch(messages[1].content,/до [46]/);
   env.AI.run=honest;

   env.PREDICTION_EXECUTOR='on';
   const names=[],recording={do:async(name,config,work)=>{names.push(name);return work();}},model0=env.AI.run;let inFlight=0,most=0;
   env.AI.run=async(...args)=>{most=Math.max(most,++inFlight);await new Promise(resolve=>setTimeout(resolve,50));try{return await model0(...args);}finally{inFlight--;}};
   const real=await runPredictionExecutorWorkflow(env,{size:3,key:'instance-1',filmIds:['film:999999']},recording);
   env.AI.run=model0;
   assert.ok(most>1,'Films are computed at once');
   assert.deepEqual(names.filter(name=>/^(film|submit)/.test(name)),['film-0','film-1','film-2','submit-0-0'],'one submit for the group, after every computed item is stored');
   assert.equal(real.status,'done',JSON.stringify(real));
   assert.equal(count('film_prediction_version'),versions+3,JSON.stringify(real));
   assert.deepEqual([count('film_prediction_research'),count('film_tmdb_collection')],[3,3]);
   assert.equal(sql(copy,"SELECT MIN(json_extract(facts_json,'$.read.webChars')) n FROM film_prediction_research")[0].n,'The crew plans a heist.'.length,'the search text reaches the stored research');

   // AIR-1282: the Watchlist bound travels to the batch start; with no ready member `on` takes nothing and pays nothing, and without it the queue is back
   env.PREDICTION_EXECUTOR_SCOPE='watchlist';
   const spentCalls=prompts.length+searches,bounded=await run({size:3,key:'instance-bounded'});
   assert.deepEqual([bounded.status,prompts.length+searches],['idle',spentCalls],JSON.stringify(bounded));
   delete env.PREDICTION_EXECUTOR_SCOPE;

   // an empty balance pauses the run: no Film is failed and the lease is given back
   sql(copy,'DELETE FROM film_prediction_research');creditsEmpty=true;
   sql(copy,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:7',1,'Film 7','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:7','tmdb','7',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:7',1,2021,100,'A heist.','[\"Drama\"]','{}','2026-12-15T10:00:00.000Z')");
   const failures=()=>count('film_prediction_retry'),failed=failures();
   const broke=await run({size:3,key:'instance-2'});
   assert.deepEqual([broke.status,broke.reason,broke.results],['stopped','quota',[]],JSON.stringify(broke));assert.equal(failures(),failed);
   assert.equal(sql(copy,"SELECT json_extract(document_json,'$.status') s FROM prediction_lease")[0]?.s==='running',false,'the lease is given back');
   creditsEmpty=false;

   // the pause, before a run and in the middle of one
   const pause=paused=>sql(copy,"INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES ('predictions',"+paused+",1,'2026-12-28T00:00:00.000Z','owner') ON CONFLICT (process) DO UPDATE SET paused="+paused+",revision=revision+1");
   const leaseFree=()=>sql(copy,"SELECT json_extract(document_json,'$.status') s FROM prediction_lease")[0]?.s!=='running';
   pause(1);let calls=prompts.length+searches;
   assert.deepEqual(await run({}),{status:'paused',reason:'background_paused'});
   assert.equal(prompts.length+searches,calls);
   env.PREDICTION_COLLECTION_BACKFILL='on';
   assert.equal((await run({task:'collections'})).status,'paused','the backfill honours the pause');
   // a pause that cannot be read holds, under its own name
   const db=env.DB;env.DB={...db,prepare:text=>{if(text.includes('FROM background_pause'))throw new Error('Too many subrequests.');return db.prepare(text);},batch:list=>db.batch(list)};
   for(const payload of [{},{task:'collections'}])assert.deepEqual(await run(payload),{status:'paused',reason:'pause_unreadable'});
   env.DB=db;
   delete env.PREDICTION_COLLECTION_BACKFILL;pause(0);
   const search=env.AI.websearch,model=env.AI.run;
   env.AI.websearch=async input=>{pause(1);return search(input);};
   calls=prompts.length;
   const held=await run({size:3,key:'instance-3'});
   assert.deepEqual([held.status,held.reason,held.results],['stopped','background_paused',[]],JSON.stringify(held));
   assert.equal(prompts.length,calls,'no model call after the pause');assert.ok(leaseFree());
   pause(0);
   // a lost lease stops the paid calls
   env.AI.websearch=async input=>{sql(copy,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.runId','00000000-0000-4000-8000-000000000000')");return search(input);};
   calls=prompts.length;
   const lost=await run({size:3,key:'instance-4'});
   assert.deepEqual([lost.status,lost.reason],['stopped','lease_lost'],JSON.stringify(lost));
   assert.equal(prompts.length,calls,'no model call after the lease is lost');
   sql(copy,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.status','idle','$.expiresAt',0)");
   // a Film that fails by itself takes a retry attempt; three in a row end the portion. A completion that fails once is repeated.
   env.AI.websearch=search;env.AI.run=async()=>({get usage(){throw new Error('boom');}});
   const addFilms=(...ids)=>{for(const n of ids)sql(copy,`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:${n}',1,'Film ${n}','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:${n}',1,2021,100,'A heist.','["Drama"]','{}','2026-12-15T10:00:00.000Z')`);};
   addFilms(11,12,13,14);
   const retries=failures();
   const crashed=await run({size:5,key:'instance-5'});
   assert.deepEqual([crashed.status,crashed.reason,crashed.results.length],['stopped','runner_aborted',3],JSON.stringify(crashed));
   assert.equal(failures(),retries+3,'each took a retry attempt');assert.ok(leaseFree(),'the lease is given back');
   // a storage fault is not the Film's: no attempt is taken
   env.AI.run=async()=>({get usage(){throw new Error('D1_ERROR: overloaded');}});
   const stored=failures(),faulted=await run({size:3,key:'instance-6'});
   assert.deepEqual([faulted.reason,faulted.results],['runner_aborted',[]],JSON.stringify(faulted));assert.equal(failures(),stored);assert.ok(leaseFree());
   env.AI.run=model;

   // the tick starts one instance per bucket through the scheduled handler, and only in `on`
   const created=[],workflow={create:async options=>{if(created.some(row=>row.id===options.id))throw new Error('instance.already_exists');created.push(options);}};
   env.PREDICTION_EXECUTOR_WORKFLOW=workflow;
   const at=Date.now()+2*3600000,ports=last=>({activity:async()=>({busy:false,stop:null,endedAt:null,...last})});
   assert.equal((await ensurePredictionExecutor({...env,PREDICTION_EXECUTOR:'shadow'},ports(),{now:at})).status,'off');
   assert.equal((await ensurePredictionExecutor(env,ports({busy:true}),{now:at})).status,'busy');
   assert.equal((await ensurePredictionExecutor(env,ports({stop:'quota',endedAt:new Date(at-60000).toISOString()}),{now:at})).status,'backoff');
   assert.equal((await ensurePredictionExecutor(env,ports({stop:'quota',endedAt:new Date(at-3600001).toISOString()}),{now:at})).status,'started');
   assert.equal((await ensurePredictionExecutor(env,ports(),{now:at+1})).status,'not_started','one start per bucket');
   assert.deepEqual(created,[{id:'px-'+Math.floor(at/KICK_BUCKET_MS),params:{continuous:true},locationHint:'weur'}]);
   const worker=(await import(pathToFileURL(workerBundle().index).href)).default,pending=[];
   sql(copy,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.status','idle','$.expiresAt',0)");
   const tick=async()=>{created.length=0;pending.length=0;await worker.scheduled({cron:'1-59/2 * * * *',scheduledTime:Date.now()},env,{waitUntil:work=>pending.push(work)});await Promise.allSettled(pending);return created.length;};
   const latest=change=>sql(copy,'UPDATE prediction_run SET document_json=json_set(document_json,'+change+') WHERE latest=1');
   assert.equal(await tick(),0,'the second interrupted portion in a row waits its tier');
   sql(copy,"UPDATE prediction_run SET document_json=json_set(document_json,'$.stopReason','manifest_spent') WHERE rowid=(SELECT rowid FROM prediction_run ORDER BY rowid DESC LIMIT 1 OFFSET 1)");
   assert.equal(await tick(),1,'an interrupted portion is revived by the next tick');
   // an instance that died leaves its run open: the wait counts from the end of its lease
   latest("'$.status','running','$.createdAt','"+new Date().toISOString()+"'");
   assert.equal(await tick(),1,'a dead instance is revived once its lease is gone');
   latest("'$.status','partial'");
   // the tiers of the other background processes: an interrupted portion is revived at once, repeats and provider outages wait 1, 5, 15, 60 minutes, a quota an hour
   assert.deepEqual([1,2,3,4,9].map(n=>retryDelayMs('crashed',n)/60000),[1,5,15,60,60]);
   assert.deepEqual([1,2,3].map(n=>retryDelayMs('api_error',n)/60000),[5,15,60]);
   assert.equal(retryDelayMs('quota',1),60*60000);
   const ago=ms=>new Date(at-ms).toISOString();
   for(const stop of ['runner_aborted','storage_error','crashed','lease_expired']){
    created.length=0;
    assert.equal((await ensurePredictionExecutor(env,ports({stop,runId:'dead-'+stop,streak:1,endedAt:ago(1000)}),{now:at})).status,'started',stop+' is revived by the next tick');
    assert.equal(created[0].id,'px-after-dead-'+stop);
    assert.equal((await ensurePredictionExecutor(env,ports({stop,streak:2,endedAt:ago(60000)}),{now:at})).status,'backoff',stop+' again');
   }
   // a standing Scheduled Task's run, abandoned or stopped, holds nothing once its lease is gone
   for(const change of ["'$.status','running','$.taskId','task45','$.createdAt','"+new Date().toISOString()+"'","'$.status','partial','$.taskId','task45','$.stopReason','quota','$.completedAt','"+new Date().toISOString()+"'"]){latest(change);assert.equal(await tick(),1,'a foreign run does not hold the start');}
   sql(copy,"UPDATE prediction_run SET document_json=json_remove(document_json,'$.taskId') WHERE latest=1");
   for(const stop of ['api_error','model_unavailable'])assert.equal((await ensurePredictionExecutor(env,ports({stop,endedAt:new Date(at-60000).toISOString()}),{now:at})).status,'backoff',stop);
   // an outage of the search: the stored reason holds the next start
   addFilms(21,22);
   env.AI.websearch=async()=>new Response('',{status:500});
   const outage=await run({continuous:true,key:'instance-outage'});
   assert.deepEqual([outage.status,outage.reason],['stopped','api_error'],JSON.stringify(outage));
   assert.equal(await tick(),0,'no paid portion during an outage');
   // every Film moved while it was computed: nothing committed or failed, so no successor
   env.AI.websearch=async input=>{sql(copy,"UPDATE film_metadata SET synopsis=synopsis||' moved',updated_at='2026-12-28T00:00:00.000Z'");return search(input);};
   created.length=0;
   const moved=await run({continuous:true,key:'instance-moved'});
   assert.equal(moved.status,'done',JSON.stringify(moved));assert.ok(moved.results.length>0&&moved.results.every(row=>row.status!=='created'&&row.status!=='validation_failure'),JSON.stringify(moved));
   assert.equal(created.length,0,'no successor without progress');
   env.AI.websearch=search;
   // a database refusing for load is waited out and repeats no paid call
   addFilms(31);
   const realDb=env.DB;let refusals=2;
   env.DB=new Proxy(realDb,{get(target,key){
    if(key!=='prepare')return typeof target[key]==='function'?target[key].bind(target):target[key];
    return text=>{if(refusals>0&&/FROM prediction_spend/i.test(text)){refusals--;throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');}return target.prepare(text);};
   }});
   const paid=prompts.length;
   const patient=await runPredictionExecutorWorkflow(env,{size:1,key:'instance-overload'},step,{sleep:async ms=>waits.push(ms)});
   env.DB=realDb;
   assert.equal(patient.status,'done',JSON.stringify(patient));
   assert.deepEqual(waits,[2000,10000]);
   assert.equal(prompts.length-paid,2,'facts and prediction once each');
   // statuses are matched by filmId, and a failed Film step does not lose its neighbours' paid items
   addFilms(35,36,37);
   const sent=[],fake={post:async(path,body)=>{
    if(path.endsWith('/batch/start'))return {status:'running',runId:'run-group',lease:{epoch:1},profile:{body:{}},films:[35,36,37].map(n=>({filmId:'film--'+n,modelMetadata:{title:'Film '+n}}))};
    if(path.endsWith('/heartbeat'))return {status:'running'};
    if(path.endsWith('/complete'))return {status:'partial',counts:{created:1}};
    sent.push(body.items.map(item=>item.filmId));
    return {results:body.items.map(item=>({filmId:item.filmId,status:'status-of-'+item.filmId})).reverse()};
   }};
   const oneDies={do:async(name,config,work)=>{if(name==='film-1')throw new Error('step failed');return work();}};
   const partial=await runPredictionExecutor(env,{size:3,key:'instance-group'},oneDies,fake);
   assert.deepEqual(sent,[['film--35','film--37']],'the neighbours of the failed step are submitted');
   assert.deepEqual([partial.status,partial.reason],['stopped','runner_aborted'],JSON.stringify(partial));
   assert.deepEqual(partial.results.map(row=>row.status),['status-of-film--35','status-of-film--37']);
   // two instances that really die: the second start closes the first run, and the wait escalates
   env.PREDICTION_EXECUTOR_WORKFLOW=workflow;
   addFilms(41,42);
   const dying={do:async(name,config,work)=>{if(/^(film|complete)/.test(name))throw new Error('instance died');return work();}};
   const expire=at=>sql(copy,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.expiresAt',"+at+")");
   sql(copy,"UPDATE prediction_run SET document_json=json_set(document_json,'$.stopReason','manifest_spent') WHERE latest=1");
   for(const n of [1,2]){await assert.rejects(runPredictionExecutorWorkflow(env,{size:1,key:'instance-dies-'+n},dying),/instance died/);expire(Date.now()-1);}
   const stops=sql(copy,'SELECT document_json d FROM prediction_run ORDER BY rowid DESC LIMIT 2').map(row=>JSON.parse(row.d).stopReason??null);
   assert.deepEqual(stops,[null,'lease_lost_recovered']);
   assert.equal(await tick(),0,'the second death in a row waits its tier');
   expire(Date.now()-5*60000-1);
   assert.equal(await tick(),1);
   // a Scheduled Task run after the executor's own quota stop does not cancel that wait
   sql(copy,"UPDATE prediction_run SET document_json=json_set(document_json,'$.taskId','task45') WHERE latest=1");
   sql(copy,"UPDATE prediction_run SET document_json=json_set(document_json,'$.stopReason','quota','$.completedAt','"+new Date().toISOString()+"') WHERE rowid=(SELECT rowid FROM prediction_run ORDER BY rowid DESC LIMIT 1 OFFSET 1)");
   assert.equal(await tick(),0,'the quota wait stays');
   sql(copy,"UPDATE prediction_run SET document_json=json_set(document_json,'$.stopReason','manifest_spent') WHERE rowid IN (SELECT rowid FROM prediction_run ORDER BY rowid DESC LIMIT 2)");
   // a start refused for load is asked again under the same invocation key
   const asked=[];
   await runPredictionExecutor(env,{size:1,key:'instance-load'},step,{post:async(path,body)=>{asked.push(body.invocationKey);return asked.length<2?{status:'blocked',retryable:true}:{status:'already_running'};}},{sleep:async()=>{}});
   assert.equal(asked.length,2);assert.equal(asked[0],asked[1]);
   // a portion with progress starts its successor; an empty or stopped one does not
   created.length=0;
   addFilms(23,24);
   const portion=await run({continuous:true,key:'instance-7'});
   assert.equal(portion.status,'done',JSON.stringify(portion));assert.ok(portion.results.length>0);
   assert.deepEqual(created,[{id:'px-next-'+portion.runId,params:{continuous:true},locationHint:'weur'}]);
   delete env.PREDICTION_EXECUTOR_WORKFLOW;

   // ADR 0325: a run pinned to a Taste Profile that is no longer active commits nothing and holds nothing; the portion ends under its own reason, not as a storage fault
   const published={...JSON.parse(env.BUCKET.records.get('enrichment/profile/versions/3.json')),version:4,profileHash:'9'.repeat(64)};
   env.BUCKET.records.set('enrichment/profile/versions/4.json',JSON.stringify(published));
   const websearch=env.AI.websearch,binding=env.DB;
   const republication=async key=>{
    const committed=count('film_prediction_version'),retried=failures(),out=await run({size:2,key});
    assert.deepEqual([out.status,out.reason,out.results],['stopped','profile_changed',[]],JSON.stringify(out));
    assert.equal(count('film_prediction_version'),committed,'nothing is committed under the old profile');
    assert.equal(failures(),retried,'no Film takes a retry attempt');assert.ok(leaseFree());
    assert.equal(JSON.parse(sql(copy,'SELECT document_json d FROM prediction_run WHERE latest=1')[0].d).stopReason,'profile_changed');
   };
   // published while the portion is computed
   addFilms(61,62);
   env.AI.websearch=async input=>{env.AI.websearch=websearch;await PredictionD1.saveMutable(env,'enrichment/profile/current.json',published);return websearch(input);};
   await republication('instance-profile');
   // published between the start's profile read and its first observation: the observation then names the new profile, so only the live comparison sees it
   const activate=version=>sql(copy,'UPDATE prediction_profile SET active=0 WHERE active=1;UPDATE prediction_profile SET active=1 WHERE version='+version);
   activate(3);
   let flipped=false;
   env.DB=new Proxy(binding,{get(target,key){
    if(key!=='prepare')return typeof target[key]==='function'?target[key].bind(target):target[key];
    return text=>{if(!flipped&&text.startsWith('SELECT version, profile_hash FROM (')){flipped=true;activate(4);}return target.prepare(text);};
   }});
   await republication('instance-profile-start');
   env.DB=binding;assert.ok(flipped);activate(3);
   // the hold of a Task-shaped client is refused the same way, and the run is still closable
   addFilms(63);
   const taken=(await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:1})).data;
   assert.equal(taken.status,'running',JSON.stringify(taken));
   activate(4);
   const refused=await tool('prediction_batch_hold',{runId:taken.runId,epoch:taken.lease.epoch,taskId:'task00',items:[{filmId:taken.films[0].filmId,prediction}]});
   assert.equal(refused.data.code,'profile_changed',refused.text);
   assert.equal(count('prediction_batch_stage WHERE held_by_run_id=\''+taken.runId+'\''),0,'nothing is held under the old profile');
   assert.equal((await tool('prediction_complete',{runId:taken.runId,taskId:'task00',reason:'profile_changed'})).isError,false);
   activate(3);

   sql(copy,"INSERT INTO prediction_spend (month,service,calls,micro_usd,updated_at) VALUES ('2000-01','model',1,1,'2000-01-01T00:00:00.000Z')");
   sql(copy,"UPDATE prediction_spend SET micro_usd=20000000 WHERE service='search'");
   assert.deepEqual(await run({}),{status:'paused',reason:'spend_limit'},'20 USD after the first two months');

   // AIR-1231: the backfill has its own variable and reads one bounded page
   assert.deepEqual(await run({task:'collections'}),{status:'off'});
   env.PREDICTION_COLLECTION_BACKFILL='on';
   const page=await run({task:'collections',limit:1});
   assert.deepEqual([page.status,page.written],['more',1],JSON.stringify(page));
   sql(copy,'DELETE FROM film_tmdb_collection');
   const fetching=globalThis.fetch;
   globalThis.fetch=async(input,init)=>String(input).includes('themoviedb')?new Response('',{status:429}):fetching(input,init);
   const backlog=await readCollectionBacklog(env,{limit:200});
   const limited=await run({task:'collections',after:''});
   assert.ok(backlog.length>0);
   assert.deepEqual(limited,{status:'rate_limited',written:0,unknown:0,after:null},JSON.stringify(backlog));
   globalThis.fetch=fetching;
  }finally{globalThis.fetch=realFetch;}
 }});
 console.log('film prediction Worker executor: ok');
}
