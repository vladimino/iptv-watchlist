// AIR-917 / B: what the EPG step still holds when it enters the memory-heaviest span.
//
// `seal_stage` (plan, archive, emit) is where production hits `Worker exceeded memory limit`. `epgSync` used to enter it with the title and people mirrors it loaded for the localization, the
// scan result object (and through it the whole catalog) and, for a sealed publication, the rebuilt catalog, all dead but still reachable from its frame. This test runs the REAL `epgSync`
// over a stubbed feed, forces a collection at the moment it hands over to `stageSealedGeneration`, and requires that none of those objects survive. Weak references are the proof: nothing
// here measures memory, so the result is exact and does not depend on the machine.
//
// It also keeps the handover itself honest: the staged generation still receives the programme report and the run it always received, the catalog bytes the stage never read are no longer
// passed, and the non-sealed publication path still gets its catalog.
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

v8.setFlagsFromString('--expose-gc');
const collect=vm.runInNewContext('gc');
const settle=async()=>{for(let i=0;i<4;i++){collect();await new Promise(resolve=>setTimeout(resolve,0));}};

const xmltv=time=>new Date(time).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
const start=Date.now()+10*3600000;
const xml=`<tv><channel id="c1"><display-name>Кино</display-name></channel><programme channel="c1" start="${xmltv(start)}" stop="${xmltv(start+170*60000)}"><title>Heat (1995)</title><desc>Описание</desc></programme></tv>`;

async function scenario({sealed,length=null,live=false,dropAfter=null,sealedOnce=false}){
 const context=loadWorker();
 const call=code=>vm.runInContext(code,context);
 const lines=[];context.console.log=line=>lines.push(String(line));
 context.fetch=async url=>{
  const href=String(url);
  if(href==='https://epg.test/guide.xml')return length===null?new Response(xml):new Response(xml,{headers:{'content-length':length}});
  if(href.startsWith('https://query.wikidata.org/'))return Response.json({results:{bindings:[]}});
  return new Response('',{status:404});
 };
 const bucket=new MemoryBucket();
 const seed=async(key,value)=>bucket.put(key,JSON.stringify(value));
 const film={id:'film1',title:'Heat',original:'Heat',year:1995,url:'https://letterboxd.com/film/heat-1995/',tmdbId:'165',runtime:170,aliases:['Heat']};
 // Big, unique mirrors and catalog: the weak references below are taken on the objects the step itself parses out of these.
 const titles={};for(let i=0;i<500;i++)titles['t'+i]={ru:'Название '+i,note:'x'.repeat(200)};
 const people={};for(let i=0;i<500;i++)people['p'+i]={ru:'Имя '+i,note:'y'.repeat(200)};
 const catalog={};for(let i=0;i<800;i++)catalog['tmdb_'+(1000+i)]={id:'tmdb_'+(1000+i),tmdbId:String(1000+i),title:'Каталог '+i,aliases:['a'+i],shows:[],genres:['Drama'],note:'n'.repeat(40)};
 await seed('titles.json',titles);await seed('people.json',people);await seed('epg/discovered-films.json',catalog);
 await seed('programme.json',{runId:'old-run',updatedAt:'2026-11-02T00:00:00.000Z',films:[],stats:{epgEnd:start}});
 await seed('watchlist.json',{updatedAt:'2026-11-01T00:00:00.000Z',films:[film]});
 await seed('sync.json',{runId:'new-run',stage:'epg'});

 // Weak references to the objects the step parsed, taken where they are handed to their last reader.
 const weak={};
 const wrap=(name,key,index)=>{const original=call(name);context[name]=function(...args){weak[key]=new WeakRef(args[index]);return original.apply(this,args);};};
 wrap('localizeFilmTitles','titles',1);wrap('localizeByLetterboxd','people',1);
 const replace=call('replaceCatalogAvailability');
 context.replaceCatalogAvailability=function(...args){weak.catalogIn=new WeakRef(args[0]);const out=replace.apply(this,args);weak.catalogOut=new WeakRef(out.catalog);rebuilt=true;return out;};

 const entered={};
 const scan=call('scanEPG');context.scanEPG=function(body,inputs,...rest){entered.scanInputKeys=[...new Set(inputs.filter(f=>f.catalogOnly).flatMap(f=>Object.keys(f)))].sort();return scan.call(this,body,inputs,...rest);};
 let sealedReads=0;
 context.sealedPublishAvailable=async()=>sealed&&(!sealedOnce||++sealedReads===1);
 // The published generation is reported only after the catalog was rebuilt, so every read before it takes the plain R2 path and only the sealed branch sees a live pin.
 let rebuilt=false;
 let generationReads=0;
 // The Discovery authority answers the catalog read like D1 does: the whole catalog, or the film-by-film projection of the `project` option.
 if(live)context.DiscoveryAuthority={ownsKey:key=>key==='epg/discovered-films.json',async routeRead(env,key,options){const whole=await stored(key),project=typeof options?.project==='function'?options.project:null;return {handled:true,value:project?Object.fromEntries(Object.entries(whole).map(([id,film])=>[id,project(film)])):whole};}};
 if(live)await seed(call('EPG_GENERATION_KEY'),{programmeRunId:'old-run',phase:'published'});
 const stored=async key=>JSON.parse(await (await bucket.get(key)).text());
 context.PublishedEpg={async readDocumentAt(env,run,part){return stored(part==='watchlist'?'watchlist.json':'programme.json');},async currentGeneration(){generationReads++;if(dropAfter!==null&&generationReads>dropAfter)return null;return sealed&&(live||rebuilt)?{programmeRunId:'old-run',phase:'published',fence:'f1'}:null;}};
 context.stageSealedGeneration=async(env,run,args)=>{
  entered.pendingKeys=Object.keys(args.pending).sort();
  entered.programmeRunId=args.pending['programme.json']?.runId;
  await settle();
  entered.alive=Object.fromEntries(Object.entries(weak).map(([key,ref])=>[key,ref.deref()!==undefined]));
  return {runId:run.runId,stage:'seal',remaining:0};
 };
 context.publishGenerationWithLedger=async(env,runId,holder,meta,pending)=>{entered.legacyPendingKeys=Object.keys(pending).sort();entered.legacyCatalogAlive=pending['discovered-films.json']!=null;entered.legacyCatalogKeys=Object.keys(Object.values(pending['discovered-films.json']||{})[0]||{}).sort();return {authoritative:false,mirrored:false};};
 for(const name of ['queueCommittedDiscovery','persistScan','persistEvents','copyEpgGeneration','refreshPredictionQueue'])context[name]=async()=>{};
 context.completeWithRatings=async(env,run)=>({runId:run.runId,stage:'complete'});

 const run={runId:'new-run',stage:'epg',startedAt:'2026-11-03T15:59:24.928Z',pages:1,pending:[],watchlist:[film]};
 const env={BUCKET:bucket,LETTERBOXD_USERNAME:'fixture',EPG_XML_URL:'https://epg.test/guide.xml'};
 const result=await call('epgSync')(env,run);
 const trail=lines.map(line=>{try{return JSON.parse(line);}catch{return null;}}).filter(event=>event?.event==='epg_memory_boundary');
 return {result,entered,weak:Object.keys(weak),trail};
}

// Sealed publication: the heavy span is entered without the mirrors, the scan result and the catalog.
{
 const {result,entered,weak,trail}=await scenario({sealed:true});
 // AIR-917: the markers that bound the span between the feed fetch and the hand-over to seal_stage, in order, with integer counters only and nothing per film.
 assert.deepEqual(trail.map(event=>event.boundary+':'+event.edge),['epg_scan_fetch:exit','epg_scan_inputs:exit','epg_scan_parse:enter','epg_scan_parse:exit','epg_programme_read:enter','epg_programme_read:exit','epg_report_build:exit','epg_pre_seal:exit']);
 for(const event of trail)for(const [key,value] of Object.entries(event))if(!['event','runId','boundary','edge','at'].includes(key))assert.ok(Number.isSafeInteger(value)&&value>=0,key+' is a bounded counter');
 assert.equal(trail.find(event=>event.boundary==='epg_scan_inputs').count,800,'the cached catalog size is reported as a count');
 assert.equal('bytes' in trail.find(event=>event.boundary==='epg_scan_fetch'),false,'a feed without a content-length reports no size, not zero');
 assert.equal(result.stage,'seal');
 assert.deepEqual(weak.sort(),['catalogIn','catalogOut','people','titles'],'every probe must have been armed, or the test proves nothing');
 assert.deepEqual(entered.alive,{catalogIn:false,catalogOut:false,people:false,titles:false},'dead data must not be held through seal_stage');
 assert.equal(entered.programmeRunId,'new-run','the stage still receives the programme report');
 assert.deepEqual(entered.pendingKeys,['programme.json'],'the catalog the stage never read is not handed over');
}

// The declared feed length: a real zero is reported as zero, an absent or malformed header is unknown (no field), a number is the number.
for(const [length,expected] of [['0',0],['1234',1234],['abc',undefined],['',undefined],['-5',undefined],['1e3',undefined]]){
 const {trail}=await scenario({sealed:true,length});
 const fetched=trail.find(event=>event.boundary==='epg_scan_fetch');
 assert.equal(fetched.bytes,expected,'content-length '+JSON.stringify(length));
 if(expected===undefined)assert.equal('bytes' in fetched,false);
}
// The cached catalog is counted from the one enumeration the scan inputs already need: no second key array, and the summary reuses the scalar.
{
 const worker=(await import('node:fs')).readFileSync('src/worker.js','utf8');
 const at=worker.indexOf("tracedPhase(run.runId,'epg_input_scan'"),closure=worker.slice(at,worker.indexOf("const now=scanned.now",at));
 assert.doesNotMatch(closure,/Object\.keys\(/,'no key array is built for the count');
 assert.equal(closure.match(/Object\.values\(cache\)/g).length,1,'the catalog is enumerated once');
 assert.match(closure,/catalog:value\.cacheCount/);
}

// The non-sealed publication still receives and publishes its catalog.
{
 const {result,entered}=await scenario({sealed:false});
 assert.equal(result.stage,'complete');
 assert.deepEqual(entered.legacyPendingKeys,['discovered-films.json','programme.json']);
 assert.equal(entered.legacyCatalogAlive,true);
}

// AIR-917: a sealed publication scans a projected catalog (the index fields only), the other paths scan and publish the whole catalog.
{
 const index=['id','tmdbId','title','aliases','catalogOnly'];
 const sealedRun=await scenario({sealed:true,live:true});
 assert.equal(sealedRun.result.stage,'seal');
 assert.deepEqual(sealedRun.entered.scanInputKeys,[...index].sort(),'a sealed publication scans the projected catalog: no genres, note or shows');
 assert.deepEqual(sealedRun.entered.pendingKeys,['programme.json'],'the sealed stage still receives no catalog');
 const plain=await scenario({sealed:false});
 assert.ok(plain.entered.scanInputKeys.includes('genres')&&plain.entered.scanInputKeys.includes('note')&&plain.entered.scanInputKeys.includes('shows'),'a non-sealed publication scans the whole catalog');
 assert.deepEqual(plain.entered.legacyCatalogKeys,['aliases','epgLastAiring','genres','id','note','shows','showsProgrammeRunId','title','tmdbId']);
 // The pin disappears after the projected scan: the whole catalog is read again and is what the legacy publication receives.
 const moved=await scenario({sealed:true,live:true,dropAfter:1});
 assert.equal(moved.result.stage,'complete');
 assert.deepEqual(moved.entered.scanInputKeys,[...index].sort(),'the scan was projected');
 assert.deepEqual(moved.entered.legacyPendingKeys,['discovered-films.json','programme.json']);
 assert.deepEqual(moved.entered.legacyCatalogKeys,['aliases','epgLastAiring','genres','id','note','shows','showsProgrammeRunId','title','tmdbId'],'the legacy publication gets the whole catalog, never the projection');

 // The seal turns out unavailable after the projected scan while the pin is still live: the whole catalog is read again for the legacy publication.
 const unsealed=await scenario({sealed:true,live:true,sealedOnce:true});
 assert.equal(unsealed.result.stage,'complete');
 assert.deepEqual(unsealed.entered.scanInputKeys,[...index].sort());
 assert.deepEqual(unsealed.entered.legacyPendingKeys,['discovered-films.json','programme.json']);
 assert.deepEqual(unsealed.entered.legacyCatalogKeys,['aliases','genres','id','note','shows','title','tmdbId'],'the legacy publication gets the whole catalog, never the projection');
}

console.log('epg seal retention: the mirrors, the scan result and the catalog are released before seal_stage, and the handover to the stage and to the legacy publication is unchanged');
