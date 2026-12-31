// AIR-750: offline memory profile of the `epg_input_scan` callback of `epgSync` (src/worker.js), on synthetic objects sized like production.
// Run after `npm run build`:  node --expose-gc scripts/epg-input-scan-profile.mjs [--catalog 13500] [--cacheMB 8] [--programmes 150000] [--watchlist 396] [--chunk 65536] [--matched 0] [--airingContext]
// AIR-1318: `--matched N` makes N programmes air a watchlist film, with the optional XMLTV fields; `--airingContext` collects their context (ADR 0333), measured retained and at the peak.
// It reproduces only the callback: parse `epg/discovered-films.json` (one document), build the catalog-only film list exactly as the
// callback does (`{...f,catalogOnly:true}`), then run the built Worker's `scanEPG` over a chunked XMLTV stream. No network, no R2, no private
// data. Node heapUsed is an allocation proxy, not the 128 MB workerd isolate limit (which also counts external memory); the numbers rank
// the stages and show what is retained, they do not reproduce the production kill.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const args=process.argv.slice(2),value=(name,fallback)=>{const i=args.indexOf(name);return i>=0?args[i+1]:fallback;};
const CATALOG=Number(value('--catalog','13500')),CACHE_MB=Number(value('--cacheMB','8')),PROGRAMMES=Number(value('--programmes','150000')),WATCH=Number(value('--watchlist','396')),CHUNK=Number(value('--chunk','65536'));
const MATCHED=Number(value('--matched','0')),CONTEXT=args.includes('--airingContext'),every=MATCHED?Math.floor(PROGRAMMES/MATCHED):0;
const MB=bytes=>Math.round(bytes/1048576*10)/10;
if(!fs.existsSync('dist/server/index.js')){console.error('Run npm run build first');process.exit(2);}
if(!global.gc){console.error('Run with --expose-gc');process.exit(2);}

const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,AbortSignal,AbortController,crypto:webcrypto,structuredClone,ReadableStream,setTimeout,clearTimeout,setInterval,clearInterval,queueMicrotask,console:{...console,log(){}},fetch:async()=>new Response('',{status:404})});
vm.runInContext(fs.readFileSync('dist/server/index.js','utf8').replace(/export \{[^}]+\};/g,'').replace('export const DiscoveryContinuation=','globalThis.DiscoveryContinuation=').replace('export default','globalThis.worker='),ctx);
if(typeof ctx.scanEPG!=='function'){console.error('scanEPG is not reachable in the bundle');process.exit(2);}

const pad=n=>'x'.repeat(n);
const film=(i,extra={})=>({id:'tmdb_'+(100000+i),title:'Catalog Film '+i,original:'Original Catalog Film '+i,year:1950+i%70,tmdbId:String(100000+i),genres:['Drama'],runtime:90+i%60,synopsis:pad(0),aliases:['Original Catalog Film '+i,'Alias '+i],movieTitles:['Catalog Film '+i],...extra});
// Size the catalog document to the production byte count by padding the synopsis.
const base=JSON.stringify(film(0)).length,synopsis=Math.max(0,Math.round(CACHE_MB*1048576/CATALOG)-base-20);
let catalog=Object.fromEntries(Array.from({length:CATALOG},(_,i)=>{const f=film(i);f.synopsis=pad(synopsis);return [f.id,f];}));
const catalogBody=Buffer.from(JSON.stringify(catalog));catalog=null;
const watchlist=Array.from({length:WATCH},(_,i)=>({id:'lid'+i,title:'Watch Film '+i,original:'Original Watch Film '+i,year:1980+i%40,tmdbId:String(i+1),runtime:100,aliases:['Original Watch Film '+i],movieTitles:[]}));

const xmlTime=t=>new Date(t).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
function* xmlParts(){
 const now=Date.now();yield '<?xml version="1.0"?><tv>';
 for(let c=0;c<1306;c++)yield `<channel id="ch${c}"><display-name>Channel ${c}</display-name></channel>`;
 for(let i=0;i<PROGRAMMES;i++){const start=now-70*3600000+(i%4000)*150000;
  if(every&&i%every===0&&i/every<MATCHED){yield `<programme start="${xmlTime(start)}" stop="${xmlTime(start+100*60000)}" channel="ch${i%1306}"><title>Original Watch Film ${(i/every)%WATCH}</title><sub-title>Подзаголовок фильма ${i}</sub-title><desc>${'описание '.repeat(60)}</desc><category lang="ru">Боевик</category><date>1999</date><episode-num system="onscreen">${i%7}</episode-num></programme>`;continue;}
  const known=i%10===0,title=known?`Original Catalog Film ${i%CATALOG} (${1950+(i%CATALOG)%70})`:`Unknown Film ${i%20000} (${1990+i%30})`;
  yield `<programme start="${xmlTime(start)}" stop="${xmlTime(start+100*60000)}" channel="ch${i%1306}"><title>${title}</title><desc>${pad(300)}</desc></programme>`;}
 yield '</tv>';
}
function xmlStream(){const enc=new TextEncoder(),parts=xmlParts();let pending='';let pulls=0;return new ReadableStream({async pull(controller){if(++pulls%4===0)await new Promise(resolve=>setImmediate(resolve));while(pending.length<CHUNK){const n=parts.next();if(n.done)break;pending+=n.value;}if(!pending){controller.close();return;}controller.enqueue(enc.encode(pending.slice(0,CHUNK)));pending=pending.slice(CHUNK);}});}

let peak=0;const sampler=setInterval(()=>{const m=process.memoryUsage();peak=Math.max(peak,m.heapUsed+m.external);},1);
const snap=label=>{global.gc();const m=process.memoryUsage();return {label,heapMB:MB(m.heapUsed),externalMB:MB(m.external+m.arrayBuffers)};};
const out=[snap('baseline')];
const now=Date.now(),watchTmdb=new Set(watchlist.map(f=>String(f.tmdbId)));

let t0=Date.now();peak=0;
let cache=JSON.parse(catalogBody.toString());
out.push({...snap('after cache parse'),peakMB:MB(peak),ms:Date.now()-t0});
t0=Date.now();peak=0;
const films=[...watchlist,...Object.values(cache).filter(f=>!watchTmdb.has(String(f.tmdbId))).map(f=>({...f,catalogOnly:true}))];
out.push({...snap('after catalog-only list'),peakMB:MB(peak),ms:Date.now()-t0});
t0=Date.now();peak=0;
const result=await ctx.scanEPG(xmlStream(),films,now,{policies:null,airingContext:CONTEXT});
out.push({...snap('after scanEPG'),peakMB:MB(peak),ms:Date.now()-t0,films:result.films.length,discovery:result.discovery?.length??0,uncertain:result.uncertain?.length??0,matchedShows:result.films.reduce((n,f)=>n+f.shows.length,0),contexts:result.airingContext?.length??0,contextMB:MB((result.airingContext||[]).reduce((n,r)=>n+Buffer.byteLength(r.context),0))});
if(result.airingContext){out.push(snap('context held'));result.airingContext=null;out.push(snap('context dropped'));}
clearInterval(sampler);
console.log(JSON.stringify({catalog:CATALOG,cacheDocMB:MB(catalogBody.length),programmes:PROGRAMMES,watchlist:WATCH,stages:out},null,1));
