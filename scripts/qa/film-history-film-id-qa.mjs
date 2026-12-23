// AIR-887 P17a UI QA harness (manual, not part of any test suite; needs the preinstalled Chromium/Playwright).
// Drives the REAL public/app.js film screen in headless Chromium at 1280 and 390 px. Only the network is replaced: every /api/* request is intercepted and answered
// from the responses that tests/film-history-prediction-route.mjs writes when FILM_HISTORY_QA_DUMP=<dir> is set (real 0064 fixtures through the real aggregate).
// No Worker wiring, no copied UI, no screenshots written. Usage:
//   FILM_HISTORY_QA_PAGE=10 FILM_HISTORY_QA_DUMP=/tmp/qa node tests/film-history-prediction-route.mjs
//   node scripts/qa/film-history-film-id-qa.mjs /tmp/qa
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {scoped} from '../bundle-scope.mjs';
import {sectionsOf} from '../../tests/support/film-page-sections-fixture.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const dir=process.argv[2];
if(!dir)throw new Error('usage: node scripts/qa/film-history-film-id-qa.mjs <dump dir>');
const root=path.resolve('public');
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css'};
// The one browser script the build scopes from a domain module (as build.mjs does) rather than copying from public/.
const availability=scoped('src/domain/film-availability.js','FilmAvailability');
const server=http.createServer((req,res)=>{
 const name=path.basename(new URL(req.url,'http://x').pathname);
 if(name==='film-availability.js'){res.writeHead(200,{'content-type':'text/javascript'});res.end(availability);return;}
 const file=path.join(root,name);
 if(name&&fs.existsSync(file)&&fs.statSync(file).isFile()){res.writeHead(200,{'content-type':types[path.extname(file)]||'application/octet-stream'});res.end(fs.readFileSync(file));return;}
 if(process.env.QA_VERBOSE)console.log('  fallback html for '+req.url);
 res.writeHead(200,{'content-type':'text/html'});res.end(fs.readFileSync(path.join(root,'index.html')));
});
await new Promise(resolve=>server.listen(0,resolve));
const base='http://127.0.0.1:'+server.address().port;
const NOW=Date.parse('2026-12-09T12:00:00.000Z');
const film={id:'tmdb_5',tmdbId:'5',canonicalIdentity:'tmdb:5',title:'Тестовый фильм',original:'Test Film',year:2001,genres:['Драма'],runtime:100,shows:[]};
const detail={contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:5',requested:{scheme:'tmdb_movie',value:'5'},display:{state:'resolved',title:{value:film.title}},claims:[{scheme:'tmdb',value:'5'}],
 sections:{metadata:{state:'resolved',year:film.year,runtime:film.runtime,genres:film.genres,originalTitle:film.original,poster:null,synopsis:null,url:null},credits:{state:'resolved',people:[]},...sectionsOf({catalogOnly:true,shows:[]})}};
const programme={films:[],updatedAt:new Date(NOW).toISOString(),window:{from:NOW-72*3600000,to:NOW+24*3600000},runId:'run-1'};
const results=[];
const check=(ok,label,detail='')=>{results.push({ok,label,detail});console.log((ok?'PASS ':'FAIL ')+label+(detail?' — '+detail:''));};
const browser=await chromium.launch();
for(const [width,height] of [[1280,900],[390,844]]){
 for(const scenario of ['present-paginated','conflict','partial-no-alias','partial-personal-withdrawn','absent']){
  const pages=JSON.parse(fs.readFileSync(path.join(dir,scenario+'.json'),'utf8'));
  const context=await browser.newContext({viewport:{width,height}});
  const page=await context.newPage();
  const errors=[],historyRequests=[];
  page.on('pageerror',error=>errors.push(String(error)));
  await page.route('**/api/**',route=>{
   const url=new URL(route.request().url());
   const json=(body,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if(url.pathname==='/api/enrichment/history'){
    const cursor=url.searchParams.get('cursor');historyRequests.push(cursor);
    const hit=pages.find(entry=>entry.cursor===cursor);
    return hit?json(hit.body,hit.http):json({error:'history_changed'},409);
   }
   if(url.pathname==='/api/programme')return json(programme);
   if(url.pathname.startsWith('/api/catalog/film-id/'))return json(detail);
   if(url.pathname==='/api/started')return json({ids:[]});
   if(url.pathname==='/api/ui/filter-presets')return json({presets:[]});
   if(url.pathname==='/api/events')return json({events:[],cursor:null});
   return json({});
  });
  await page.goto(base+'/film/tmdb_5');
  const label=scenario+' @'+width;
  try{
   await page.waitForSelector('[data-history-action="open"]',{timeout:15000});
   await page.click('[data-history-action="open"]');
   await page.waitForSelector('#film-screen-history .history-action[data-history-action="close"], #film-screen-history [role="alert"]',{timeout:15000});
   const events=pages.flatMap(entry=>entry.body?.history?.events||[]);
   const apiPredictions=events.filter(event=>event.type==='prediction').length;
   const last=pages[pages.length-1].body.history;
   const read=await page.evaluate(()=>{
    const root=document.querySelector('#film-screen-history');
    const items=[...root.querySelectorAll('ol.history-list > li')].map(li=>li.textContent.replace(/\s+/g,' ').trim());
    const summary=Object.fromEntries([...root.querySelectorAll('dl.history-summary > div')].map(div=>[div.querySelector('dt').textContent.trim().toUpperCase(),div.querySelector('dd').textContent.replace(/\s+/g,' ').trim()]));
    const warn=[...root.querySelectorAll('p.history-warn')].map(p=>p.innerText.replace(/\s+/g,' ').trim());
    return {items,summary,warn,alert:!!root.querySelector('[role="alert"]'),overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1};
   });
   // An event item opens with its type label (upper-cased by the page's CSS only, the text is 'Прогноз').
   const renderedPredictions=read.items.filter(text=>/^Прогноз/i.test(text)).length;
   const label=scenario+' @'+width;
   if(process.env.QA_VERBOSE)console.log('  items: '+JSON.stringify(read.items.slice(0,4)));
   console.log('  '+label+' renders: summary '+JSON.stringify(read.summary)+'; warnings '+JSON.stringify(read.warn)+'; items '+read.items.length+' (predictions '+renderedPredictions+')');
   check(errors.length===0,label+': no page errors',errors.join(' | '));
   check(!read.overflow,label+': no horizontal overflow');
   check(!read.alert,label+': no error alert');
   check(JSON.stringify(historyRequests)===JSON.stringify(pages.map(entry=>entry.cursor)),label+': exact cursor sequence',JSON.stringify(historyRequests));
   check(renderedPredictions===apiPredictions,label+': every Prediction event of the API is rendered once',renderedPredictions+' of '+apiPredictions);
   check(read.items.length===events.length,label+': every API event is rendered once',read.items.length+' of '+events.length);
   const partialExpected=last.status!=='present';
   check(read.warn.some(text=>text.startsWith('История неполная'))===partialExpected,label+': the partial indication matches the API status ('+last.status+')',JSON.stringify(read.warn));
   if(scenario==='present-paginated')check(historyRequests.length===pages.length&&pages.length>=3,label+': the UI followed '+pages.length+' pages');
   if(scenario==='conflict')check(/конфликт/.test(read.summary['ПРОГНОЗ']||''),label+': the Predictions conflict is stated in the summary',read.summary['ПРОГНОЗ']);
   if(scenario==='absent'){check(read.summary['ПРОГНОЗ']==='не сохранён',label+': the absent Prediction is stated in the summary',read.summary['ПРОГНОЗ']);check(renderedPredictions===0,label+': no Prediction item');}
   if(scenario==='partial-no-alias')check(renderedPredictions>0&&read.warn.some(text=>text.includes('Нет подтверждённого алиаса')),label+': Predictions shown with the partial indication and the alias reason as the UI words it',JSON.stringify(read.warn));
   if(scenario==='partial-personal-withdrawn')check(renderedPredictions>0&&read.warn.some(text=>text.startsWith('История неполная')),label+': Predictions shown with the partial indication',JSON.stringify(read.warn));
  }catch(error){check(false,scenario+' @'+width+': harness step',String(error).split('\n')[0]);}
  await context.close();
 }
}
await browser.close();server.close();
const failed=results.filter(entry=>!entry.ok);
console.log('\n'+(results.length-failed.length)+'/'+results.length+' checks passed');
process.exit(failed.length?1:0);
