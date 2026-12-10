// AIR-917: OFFLINE profile of the EPG input scan (`epg_input_scan` of `epgSync`): no Cloudflare, no production, no network, no production payload.
//
// The seal-only harness (`epg-path-a-feasibility.mjs`) never measured this span, yet today's fifth interruption ended inside it. This runs the REAL `scanEPG` of `src/sources.js` over a
// deterministic synthetic XMLTV feed and a synthetic cached catalog with the sizes production reported for the 10 Dec 2026 run (14,313 catalog films, about 13,940 discovery candidates,
// 290 watchlist films), building the scan inputs exactly like `epgSync` does, in a fresh Node process whose old space is capped at --heap-mb, sampling heap and external memory every
// 10 ms. Node heap + external is a PROXY, never Cloudflare isolate accounting, and the feed size is an assumption (`--programmes`, `--desc-bytes`): production does not log it.
//
//   node scripts/epg-scan-feasibility.mjs measure [--heap-mb 128] [--repeat 5] [--catalog 14313] [--candidates 13940] [--programmes 60000] [--desc-bytes 1500]
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadWorker} from './discovery-ledger-offline.mjs';

const SELF=fileURLToPath(import.meta.url);
const MIB=1024*1024;
const WORDS=['alpha','bravo','carbon','delta','ember','fjord','garnet','harbor','iris','juniper','kelvin','lumen','meadow','nectar','opal','prism'];
const word=i=>WORDS[i%WORDS.length]+WORDS[(i*7+3)%WORDS.length];
const title=i=>`${word(i)} ${word(i*3+1)} ${i}`;
const body=(i,bytes)=>{let text='';let n=i;while(text.length<bytes){text+=word(n)+' ';n=n*31+7;n%=1000003;}return text.slice(0,bytes);};
const xmlTime=ms=>new Date(ms).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';

// A deterministic synthetic catalog record of about the size of a production one (8 MB / 14,313 films = about 560 bytes of JSON).
function catalogFilm(i){
 return {id:'tmdb_'+(100000+i),tmdbId:String(100000+i),title:title(i+50000),original:title(i+50000),year:1950+i%75,aliases:[title(i+50000),word(i)+' '+i],genres:['Drama','Thriller'],runtime:80+i%100,
  poster:'/'+body(i,28)+'.jpg',epgLastAiring:0,shows:[],showsProgrammeRunId:null,note:body(i,170)};
}
function watchlistFilm(i){return {id:'film'+i,title:title(i+90000),original:title(i+90000),year:1960+i%60,url:'https://letterboxd.com/film/'+i+'/',tmdbId:String(900000+i),runtime:100,aliases:[title(i+90000)]};}

// The feed, produced chunk by chunk so it is never held whole: `candidates` distinct movies on air within the next 24 hours (a 90-minute slot), the rest short programmes that are scanned
// and dropped. Titles carry a year so the scan treats them as films.
function feed({candidates,programmes,descBytes,now}){
 const encoder=new TextEncoder();let n=0,header=false;const channels=800;
 return new ReadableStream({pull(controller){
  if(!header){header=true;let text='<?xml version="1.0"?><tv>';for(let c=0;c<channels;c++)text+=`<channel id="c${c}"><display-name>Channel ${c}</display-name></channel>`;controller.enqueue(encoder.encode(text));return;}
  if(n>=programmes){controller.enqueue(encoder.encode('</tv>'));controller.close();return;}
  let text='';
  for(let k=0;k<200&&n<programmes;k++,n++){
   const movie=n<candidates,channel='c'+(n%channels);
   // One owner per (channel, start): each channel airs its movies back to back (61 minute step, 60 minute films) and its short programmes in the evening, so no slot is contested.
   const lap=Math.floor(n/channels),start=movie?now+3600000+lap*61*60000:now+20*3600000+(lap%12)*31*60000,minutes=movie?60:30;
   const t=movie?`${title(n)} (${1960+n%60})`:`Show ${n}`;
   text+=`<programme channel="${channel}" start="${xmlTime(start)}" stop="${xmlTime(start+minutes*60000)}"><title>${t}</title><desc>${body(n,movie?descBytes:200)}</desc><category>Movie</category></programme>`;
  }
  controller.enqueue(encoder.encode(text));
 }});
}

const INDEX_FIELDS=['id','tmdbId','canonicalIdentity','title','original','aliases','year','runtime','movieTitles'];
const projectFilm=film=>Object.fromEntries(INDEX_FIELDS.filter(field=>Object.hasOwn(film,field)).map(field=>[field,film[field]]));
async function child({catalog,candidates,programmes,descBytes,project}){
 const context=loadWorker(),run=code=>vm.runInContext(code,context),scanEPG=run('scanEPG');
 global.gc?.();
 const mibOf=m=>Math.round(m/MIB*10)/10;
 const base=process.memoryUsage();
 const phases={};let label='setup',peakTotal=0;
 const sample=()=>{const m=process.memoryUsage(),total=m.heapUsed+m.external;peakTotal=Math.max(peakTotal,total);const entry=phases[label]||(phases[label]=0);if(total>entry)phases[label]=total;};
 const timer=setInterval(sample,10);
 const live={};const mark=name=>{sample();label=name;if(process.env.AIR917_LIVE==='1'){global.gc();const m=process.memoryUsage();live[name]=mibOf(m.heapUsed+m.external);}};
 const now=Number(process.env.AIR917_NOW)||Date.now();
 // The cached catalog and the watchlist exist as text in R2 and are parsed, like `loadJSON` does.
 mark('catalog_parse');
 const catalogText=JSON.stringify(Object.fromEntries(Array.from({length:catalog},(_,i)=>{const f=catalogFilm(i);return [f.id,project?projectFilm(f):f];})));
 const cache=JSON.parse(catalogText);
 const watchlist=Array.from({length:290},(_,i)=>watchlistFilm(i));
 const catalogBytes=catalogText.length;
 mark('scan_inputs');
 const watchlistTmdb=new Set(watchlist.map(f=>String(f.tmdbId)));
 const catalogFilms=Object.values(cache);
 const inputs=[...watchlist,...catalogFilms.filter(f=>!watchlistTmdb.has(String(f.tmdbId))).map(f=>({...f,catalogOnly:true}))];
 mark('scan');
 const started=Date.now();
 const result=await scanEPG(feed({candidates,programmes,descBytes,now}),inputs,now,{policies:null});
 const scanMs=Date.now()-started;
 mark('scan_done');
 clearInterval(timer);sample();
 if(process.env.AIR917_DUMP)fs.writeFileSync(process.env.AIR917_DUMP,JSON.stringify({films:result.films,coverage:result.coverage,discovery:result.discovery,uncertain:[...(result.uncertain||[])],stats:result.stats}));
 const digest=(await import('node:crypto')).createHash('sha256').update(JSON.stringify({films:result.films,coverage:result.coverage,discovery:result.discovery,uncertain:[...(result.uncertain||[])],stats:result.stats})).digest('hex');
 const out={scanned:true,digest,films:result.films.length,discovery:result.discovery.length,catalogBytes,scanMs,
  memoryMiB:{base:mibOf(base.heapUsed+base.external),peakTotal:mibOf(peakTotal),phasePeakTotal:Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,mibOf(v)])),live}};
 console.log(JSON.stringify(out));
}

function measure(args){
 const runs=[];
 for(let n=0;n<args.repeat;n++){
  const result=spawnSync(process.execPath,['--expose-gc',`--max-old-space-size=${args.heapMb}`,SELF,'child',...Object.entries(args.child).flatMap(([k,v])=>['--'+k,String(v)])],{encoding:'utf8',maxBuffer:1<<26,env:{...process.env,AIR917_NOW:process.env.AIR917_NOW||String(Math.floor(Date.now()/60000)*60000)}});
  const line=(result.stdout||'').trim().split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l);}catch{return null;}}).find(e=>e?.scanned);
  runs.push({line,oom:/heap out of memory|JavaScript heap|Allocation failed/i.test(result.stderr||''),status:result.status});
 }
 const ok=runs.filter(r=>r.line);
 const stat=values=>{const s=[...values].sort((a,b)=>a-b);return {min:s[0],median:s[Math.floor(s.length/2)],max:s[s.length-1]};};
 const phaseNames=[...new Set(ok.flatMap(r=>Object.keys(r.line.memoryMiB.phasePeakTotal)))];
 console.log(JSON.stringify({command:'measure',heapMb:args.heapMb,repeat:args.repeat,input:args.child,okRuns:ok.length,oomRuns:runs.filter(r=>r.oom).length,
  digests:[...new Set(ok.map(r=>r.line.digest))],films:ok[0]?.line.films,discovery:ok[0]?.line.discovery,catalogBytes:ok[0]?.line.catalogBytes,scanMs:ok.length?stat(ok.map(r=>r.line.scanMs)):null,
  baseMiB:ok.length?stat(ok.map(r=>r.line.memoryMiB.base)):null,peakTotalMiB:ok.length?stat(ok.map(r=>r.line.memoryMiB.peakTotal)):null,
  phasePeakTotalMiB:Object.fromEntries(phaseNames.map(name=>[name,stat(ok.filter(r=>r.line.memoryMiB.phasePeakTotal[name]!==undefined).map(r=>r.line.memoryMiB.phasePeakTotal[name]))])),
  live:ok[0]?.line.memoryMiB.live||null}));
}

const [command,...rest]=process.argv.slice(2);
const flag=(name,fallback)=>{const at=rest.indexOf('--'+name);return at<0?fallback:Number(rest[at+1]);};
const params={catalog:flag('catalog',14313),candidates:flag('candidates',13940),programmes:flag('programmes',60000),descBytes:flag('desc-bytes',1500),project:flag('project',0)};
if(command==='child')await child({catalog:params.catalog,candidates:params.candidates,programmes:params.programmes,descBytes:params.descBytes,project:params.project});
else if(command==='measure')measure({heapMb:flag('heap-mb',128),repeat:flag('repeat',1),child:{catalog:params.catalog,candidates:params.candidates,programmes:params.programmes,'desc-bytes':params.descBytes,project:params.project}});
else{console.error('usage: node scripts/epg-scan-feasibility.mjs measure [--heap-mb 128] [--repeat N] [--catalog N] [--candidates N] [--programmes N] [--desc-bytes N]');process.exit(2);}
