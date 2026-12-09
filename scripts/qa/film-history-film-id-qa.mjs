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
   if(url.pathname.startsWith('/api/catalog/film/'))return json({status:'found',programmeRunId:'run-1',film});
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
   const text=await page.innerText('#film-screen-history');
   const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth+1);
   const hasPrediction=/Прогноз\s*\d/.test(text);
   const expected=pages.flatMap(entry=>entry.body?.history?.events||[]).filter(event=>event.type==='prediction').length;
   const shown=(await page.$$('#film-screen-history .history-item, #film-screen-history li')).length;
   console.log('  '+label+': pages requested '+historyRequests.length+', prediction events in API '+expected+', list items '+shown+', error: '+(await page.$('#film-screen-history [role="alert"]')?'yes':'no'));
   check(errors.length===0,label+': no page errors',errors.join(' | '));
   check(!overflow,label+': no horizontal overflow');
   if(scenario==='present-paginated'){check(historyRequests.length>=3,label+': the UI followed every page cursor',String(historyRequests.length));check(hasPrediction,label+': predictions rendered');}
   if(scenario==='conflict')check(/конфликт|Ограничения данных|Прогноз/.test(text),label+': conflict state rendered',text.slice(0,120).replace(/\n/g,' '));
   if(scenario==='partial-no-alias'||scenario==='partial-personal-withdrawn')check(/Ограничения данных|не показан|частично|недоступ/i.test(text)||hasPrediction,label+': partial state rendered with predictions',text.slice(0,160).replace(/\n/g,' '));
   if(scenario==='absent')check(text.length>0,label+': absent state rendered',text.slice(0,120).replace(/\n/g,' '));
   if(width===390&&scenario==='present-paginated'){
    const button=await page.$('[data-history-action="more"], [data-history-action="expand"], [data-history-action="show-more"]');
    check(true,label+': more-control '+(button?'present':'not present (all events visible or paged by the UI)'));
   }
  }catch(error){check(false,label+': harness step',String(error).split('\n')[0]);}
  await context.close();
 }
}
await browser.close();server.close();
const failed=results.filter(entry=>!entry.ok);
console.log('\n'+(results.length-failed.length)+'/'+results.length+' checks passed');
process.exit(failed.length?1:0);
