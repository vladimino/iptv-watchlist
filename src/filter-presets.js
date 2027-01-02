const PRESET_KEY='ui/filter-presets.json';
// AIR-1262: the scenarios of the collection pages are their own document at their own route. A release refuses the whole main document on one page it
// does not know (500 for every page, and it cannot delete), so a new page is never written there and a code rollback stays safe.
const COLLECTION_PRESET_KEY='ui/collection-presets.json';
const PRESET_PATHS=['/api/ui/filter-presets','/api/ui/collection-presets'];
const EMPTY_PRESET_ETAG='"none"';
const MAX_PRESETS=30;
const MAX_PRESET_NAME=80;
const MAX_PRESET_QUERY=4000;
const EXECUTION_PRESET_VALUES={
 plot_engine:['weak','medium','strong'],
 pace:['slow','medium','fast','variable'],
 stakes:['low','medium','high'],
 decision_logic:['weak','mixed','strong'],
 protagonist_competence:['low','mixed','high'],
 opposition_competence:['low','mixed','high'],
 problem_solving:['weak','medium','strong'],
 plan_counterplan_strength:['none','weak','medium','strong'],
 multi_party_goals:['none','weak','medium','strong'],
 chemistry:['weak','medium','strong'],
 payoff:['weak','mixed','strong'],
 ending_quality:['weak','mixed','strong'],
 technical_plausibility:['weak','mixed','strong'],
};
function presetHttpEtag(object){if(!object)return EMPTY_PRESET_ETAG;if(object.httpEtag)return object.httpEtag;const etag=String(object.etag||'');return etag.startsWith('"')?etag:`"${etag}"`;}
function barePresetEtag(value){return String(value||'').trim().replace(/^W\//,'').replace(/^"(.*)"$/,'$1');}
function cleanPresetText(value,max){if(typeof value!=='string')return '';const text=value.trim().replace(/\s+/g,' ');if(!text||text.length>max||/[\u0000-\u001f\u007f]/.test(text))return '';return text;}
function cleanPresetName(value){return cleanPresetText(value,MAX_PRESET_NAME);}
function uniquePresetValues(values){return [...new Set(values)];}
const PRESET_SEARCH_SCOPES=['titles','people','plot'];
function presetSearchScope(value){
 const selected=new Set(String(value||'').split(',').map(item=>item.trim()).filter(id=>PRESET_SEARCH_SCOPES.includes(id)));
 const ordered=PRESET_SEARCH_SCOPES.filter(id=>selected.has(id));
 return !ordered.length||(ordered.length===1&&ordered[0]==='titles')?'':ordered.join(',');
}
// AIR-1106: `page` inside the stored query names the page a preset belongs to. No marker is the main page; «Программа» is `page=guide`, the
// «Фильмы» catalog is `page=films`, «Люди» is `page=people`, The limit of 30 presets is shared by these pages; the collection pages (`page=collection`) have their own document and limit.
// The keys and values of `guide` are those of public/guide-page.js (channel is a channel id, the same pattern as `CHANNEL_ID` in src/guide-route.js).
function normalizeGuideQuery(params){
 const out=new URLSearchParams({page:'guide'});
 for(const key of ['watchlist','watched'])if(['yes','no'].includes(params.get(key)))out.append(key,params.get(key));
 if(params.get('anticipated')==='1')out.append('anticipated','1');
 if(params.get('rare')==='1')out.append('rare','1');
 const channel=params.get('channel');if(channel&&/^[^\p{Cc}]{1,100}$/u.test(channel))out.append('channel',channel);
 return out.toString();
}
// The keys and values of `films` are the filters of public/catalog-search.js (`FILTER_KEYS`, `filtersOf`). The search text `q` and the order
// `csort` are deliberately not kept (owner decision, AIR-1106).
const PRESET_CATALOG_GENRES=['Боевик','Вестерн','Военный','Детектив','Документальный','Драма','Исторический','Комедия','Криминал','Мелодрама','Музыкальный','Мультфильм','Приключения','Семейный','Телефильм','Триллер','Ужасы','Фантастика','Фэнтези'];
function normalizeFilmsQuery(params){
 const out=new URLSearchParams({page:'films'});
 const keep=(key,valid)=>{const value=params.get(key);if(value!==null&&valid(value))out.append(key,value);};
 for(const key of ['cwatch','canticipated','cstarted','carchive','csoon','crare'])keep(key,value=>value==='1');
 keep('cgenre',value=>PRESET_CATALOG_GENRES.includes(value));
 keep('ccountry',value=>value.length<=150&&/^[A-Z]{2}(,[A-Z]{2})*$/.test(value));
 for(const key of ['cyfrom','cyto'])keep(key,value=>/^(19|20)\d\d$/.test(value));
 keep('cseen',value=>['yes','no'].includes(value));
 keep('crate',value=>['4','3','low','none'].includes(value));
 return out.toString();
}
// The keys and values of `people` are the filters of public/person-catalog.js. The search text and the order are not kept, as for `films`.
// «Есть в архиве» wins over «Скоро», and either replaces the old `programme` (both).
function normalizePeopleQuery(params){
 const out=new URLSearchParams({page:'people'});
 if(['actor','director','both'].includes(params.get('role')))out.append('role',params.get('role'));
 for(const key of ['subscribed','watched','watchlist'])if(params.get(key)==='1')out.append(key,'1');
 const shows=['archive','soon','programme'].find(key=>params.get(key)==='1');if(shows)out.append(shows,'1');
 return out.toString();
}
// «Коллекция» (AIR-1262): one set of saved filters for every collection. The keys and values are those of public/collection-page.js; the source of a
// collection belongs to one collection and the order is not a filter, so neither is kept.
function normalizeCollectionQuery(params){
 const out=new URLSearchParams({page:'collection'});
 const keep=(key,valid)=>{const value=params.get(key);if(value!==null&&valid(value))out.append(key,value);};
 keep('watched',value=>['yes','no'].includes(value));
 keep('programme',value=>['archive','soon'].includes(value));
 for(const key of ['watchlist','started','anticipated'])keep(key,value=>value==='1');
 keep('release',value=>['released','unreleased'].includes(value));
 keep('rating',value=>['max3','3.5','4','4.5','none','3','low'].includes(value));
 keep('prediction',value=>['max3','3.5','4','4.5','none'].includes(value));
 const keepAll=(key,valid)=>{for(const value of uniquePresetValues(params.getAll(key).filter(valid)).sort())out.append(key,value);};
 const year=value=>/^(18|19|20)\d\d$/.test(value);
 keepAll('genre',value=>PRESET_CATALOG_GENRES.includes(value));
 keep('year',year);
 keepAll('country',value=>/^[A-Z]{2}$/.test(value));
 for(const key of ['from','to'])keep(key,year);
 for(const key of ['lastChance','rare'])keep(key,value=>value==='1');
 return out.toString();
}
function normalizePresetQuery(input){
 const source=String(input??'');
 if(source.length>MAX_PRESET_QUERY)return null;
 const params=new URLSearchParams(source.replace(/^\?/,''));
 // An unknown page is refused rather than read as the main page, which would drop its keys and show it there.
 if(params.has('page'))return params.get('page')==='guide'?normalizeGuideQuery(params):params.get('page')==='films'?normalizeFilmsQuery(params):params.get('page')==='people'?normalizePeopleQuery(params):null;
 const url=new URL('https://iptv.example/');
 const add=(key,value)=>url.searchParams.append(key,String(value));
 // The page writes `soon`; `today` and `future` are the old names it still reads (AIR-434).
 if(['soon','today'].includes(params.get('shortlist')))add('shortlist',params.get('shortlist'));
 if(params.get('view')==='watchlist')add('view','watchlist');
 if(['archive','soon','future'].includes(params.get('period')))add('period',params.get('period'));
 const query=cleanPresetText(params.get('q')||'',200);if(query)add('q',query);
 const searchIn=presetSearchScope(params.get('searchIn'));if(searchIn)add('searchIn',searchIn);
 // AIR-626: a stored `sort=relevance` (a retired sort) is dropped here, on every read and write, so the preset opens with the default «Для меня».
 if(['personal','expiring','title'].includes(params.get('sort')))add('sort',params.get('sort'));
 for(const genre of uniquePresetValues(params.getAll('genre').map(value=>cleanPresetText(value,80)).filter(Boolean)).sort((a,b)=>a.localeCompare(b,'ru')))add('genre',genre);
 for(const country of uniquePresetValues(params.getAll('country').filter(value=>/^[A-Z]{2}$/.test(value))).sort())add('country',country);
 for(const mechanic of uniquePresetValues(params.getAll('mechanic').filter(value=>/^[a-z0-9_]{1,80}$/.test(value))).sort())add('mechanic',mechanic);
 for(const mood of uniquePresetValues(params.getAll('mood').filter(value=>/^[a-z0-9_]{1,80}$/.test(value))).sort((a,b)=>a.localeCompare(b,'ru')))add('mood',mood);
 for(const channel of uniquePresetValues(params.getAll('channel').map(value=>cleanPresetText(value,120)).filter(Boolean)).sort((a,b)=>a.localeCompare(b,'ru')))add('channel',channel);
 for(const [dimension,allowed] of Object.entries(EXECUTION_PRESET_VALUES))for(const value of allowed)if(params.getAll('execution').includes(`${dimension}:${value}`))add('execution',`${dimension}:${value}`);
 const year=key=>/^\d{4}$/.test(params.get(key)||'')?Number(params.get(key)):null;
 const from=year('from'),to=year('to');
 if(from!==null&&to!==null&&from>=1900&&to<=2100&&from<=to){if(from!==1900)add('from',from);if(to!==2100)add('to',to);}
 else {if(from!==null&&from>=1900&&from<=2100&&from!==1900&&to===null)add('from',from);if(to!==null&&to>=1900&&to<=2100&&to!==2100&&from===null)add('to',to);}
 const runtime=params.get('runtime');if(/^[1-9]\d*$/.test(runtime||'')&&Number.isSafeInteger(Number(runtime)))add('runtime',Number(runtime));
 if(['new','rewatch'].includes(params.get('viewing')))add('viewing',params.get('viewing'));
 if(params.get('started')==='1')add('started','1');
 if(params.get('lastChance')==='1')add('lastChance','1');
 if(params.get('anticipated')==='1')add('anticipated','1');
 if(params.get('rare')==='1')add('rare','1');
 for(const collection of uniquePresetValues(params.getAll('collection').filter(value=>/^collection:[^\p{Cc}]{1,190}$/u.test(value))).sort())add('collection',collection);
 for(const [key,param] of [['director','director'],['actor','actor']]){const id=params.get(param);if(id&&id.length<=200&&!/[\s#&?]/.test(id))add(key,id);}
 if(['3.5','4','4.5'].includes(params.get('prediction')))add('prediction',params.get('prediction'));
 if(['0.5','0.7','0.85'].includes(params.get('chance')))add('chance',params.get('chance'));
 if(['3.5','4','4.5','3','low','none'].includes(params.get('rating')))add('rating',params.get('rating'));
 return url.searchParams.toString();
}
// The only queries of the collection document.
function normalizeCollectionPreset(input){
 const source=String(input??'');
 if(source.length>MAX_PRESET_QUERY)return null;
 const params=new URLSearchParams(source.replace(/^\?/,''));
 return params.get('page')==='collection'?normalizeCollectionQuery(params):null;
}
function presetRecord(item,normalize=normalizePresetQuery){
 if(!item||typeof item!=='object'||typeof item.id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.id))return null;
 const name=cleanPresetName(item.name),query=normalize(item.query||'');
 if(!name||query===null)return null;
 const createdAt=typeof item.createdAt==='string'&&Number.isFinite(Date.parse(item.createdAt))?item.createdAt:null;
 const updatedAt=typeof item.updatedAt==='string'&&Number.isFinite(Date.parse(item.updatedAt))?item.updatedAt:createdAt;
 if(!createdAt||!updatedAt)return null;
 return {id:item.id,name,schemaVersion:1,query,createdAt,updatedAt};
}
function presetDocument(presets){return {schemaVersion:1,presets};}
function inspectPresetDocument(data,normalize=normalizePresetQuery){
 if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.presets)||data.presets.length>MAX_PRESETS)return {error:'Stored filter presets are unreadable'};
 const presets=[];
 for(const item of data.presets){const record=presetRecord(item,normalize);if(!record)return {error:'Stored filter presets are unreadable'};presets.push(record);}
 return {presets};
}
async function readPresetDocument(env,key=PRESET_KEY,normalize=normalizePresetQuery){
 const object=await env.BUCKET.get(key);
 if(!object)return {etag:EMPTY_PRESET_ETAG,presets:[],missing:true};
 let data;try{data=await object.json();}catch{return {etag:presetHttpEtag(object),error:'Stored filter presets are unreadable'};}
 const inspected=inspectPresetDocument(data,normalize);
 if(inspected.error)return {etag:presetHttpEtag(object),error:inspected.error};
 return {etag:presetHttpEtag(object),presets:inspected.presets,missing:false};
}
function presetJson(data,status=200,etag){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...(etag?{ETag:etag}:{})}});}
async function writePresetDocument(env,presets,ifMatch,key=PRESET_KEY){
 const bare=barePresetEtag(ifMatch);
 const onlyIf=bare==='none'?{etagDoesNotMatch:'*'}:{etagMatches:bare};
 const stored=await env.BUCKET.put(key,JSON.stringify(presetDocument(presets)),{onlyIf,httpMetadata:{contentType:'application/json'}});
 if(!stored)return null;
 return presetHttpEtag(stored);
}
// AIR-549: one store per request, chosen by the D1 marker. `legacy` (no binding or schema 28 absent) and `r2` serve the R2 object as before;
// `d1` serves the rows and never touches R2; a marker that cannot be read answers 503 and never falls back to R2. The R2 tests load this file
// without src/filter-presets-d1.js, which is the same as `legacy`.
async function presetAuthority(env){
 if(typeof FilterPresetsD1==='undefined')return {state:'legacy'};
 return FilterPresetsD1.readAuthority(env);
}
async function readD1PresetDocument(env){
 const read=await FilterPresetsD1.readPresets(env);
 if(!read.ok)return {unavailable:true};
 const inspected=inspectPresetDocument({schemaVersion:1,presets:read.presets});
 if(inspected.error)return {etag:FilterPresetsD1.filterPresetEtag(read.generation),error:inspected.error};
 return {etag:FilterPresetsD1.filterPresetEtag(read.generation),generation:read.generation,presets:inspected.presets,missing:read.generation===0};
}
async function filterPresetsRoute(request,env,url){
 // The collection document is one R2 object whatever the marker of the main one says.
 const own=url.pathname===PRESET_PATHS[1]||url.pathname.startsWith(PRESET_PATHS[1]+'/');
 const base=PRESET_PATHS[own?1:0],key=own?COLLECTION_PRESET_KEY:PRESET_KEY,normalize=own?normalizeCollectionPreset:normalizePresetQuery;
 const gate=own?async()=>({state:'r2',writes:'open'}):()=>presetAuthority(env);
 const authority=await gate();
 if(authority.state==='closed')return presetJson({error:'Filter presets storage unavailable'},503);
 const d1=authority.state==='d1';
 const current=d1?await readD1PresetDocument(env):await readPresetDocument(env,key,normalize);
 if(current.unavailable)return presetJson({error:'Filter presets storage unavailable'},503);
 if(current.error)return presetJson({error:current.error},500,current.etag);
 const item=url.pathname.slice(base.length+1);
 const id=item?decodeURIComponent(item):'';
 if(request.method==='GET'&&!id)return presetJson({schemaVersion:1,presets:current.presets},200,current.etag);
 if(id&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))return presetJson({error:'Unknown filter preset'},404);
 if(!['POST','PATCH','DELETE'].includes(request.method))return presetJson({error:'Not found'},404);
 const origin=request.headers.get('Origin');
 if(origin&&origin!==url.origin)return presetJson({error:'Origin not allowed'},403);
 const ifMatch=request.headers.get('If-Match');
 if(!ifMatch)return presetJson({error:'If-Match required'},428);
 if(authority.writes==='held')return presetJson({error:'Filter presets are temporarily read-only'},503);
 if(d1){if(FilterPresetsD1.filterPresetGeneration(ifMatch)!==current.generation)return presetJson({error:'Filter presets changed',presets:current.presets},412,current.etag);}
 else if(current.missing&&barePresetEtag(ifMatch)!=='none')return presetJson({error:'Filter presets changed',presets:[]},412,current.etag);
 let body=null;
 if(request.method!=='DELETE'){
  const raw=await request.text();
  if(raw.length>MAX_PRESET_QUERY+1000)return presetJson({error:'Request is too large'},400);
  try{body=JSON.parse(raw);}catch{return presetJson({error:'Invalid JSON'},400);}
  if(!body||typeof body!=='object'||Array.isArray(body))return presetJson({error:'Invalid request'},400);
 }
 const now=new Date().toISOString();
 const presets=current.presets.map(preset=>({...preset}));
 if(request.method==='POST'){
  if(presets.length>=MAX_PRESETS)return presetJson({error:'Too many filter presets'},400);
  const name=cleanPresetName(body.name),query=normalize(body.query||'');
  if(!name)return presetJson({error:'Invalid preset name'},400);
  if(query===null)return presetJson({error:'Invalid preset state'},400);
  presets.push({id:crypto.randomUUID(),name,schemaVersion:1,query,createdAt:now,updatedAt:now});
 }else{
  const index=presets.findIndex(preset=>preset.id===id);
  if(index<0)return presetJson({error:'Unknown filter preset'},404);
  if(request.method==='DELETE')presets.splice(index,1);
  else{
   const hasName=Object.hasOwn(body,'name'),hasQuery=Object.hasOwn(body,'query');
   if(!hasName&&!hasQuery)return presetJson({error:'Nothing to update'},400);
   if(hasName){const name=cleanPresetName(body.name);if(!name)return presetJson({error:'Invalid preset name'},400);presets[index].name=name;}
   if(hasQuery){const query=normalize(body.query||'');if(query===null)return presetJson({error:'Invalid preset state'},400);presets[index].query=query;}
   presets[index].updatedAt=now;
  }
 }
 if(d1){
  const committed=await FilterPresetsD1.commitPresets(env,{expectedGeneration:current.generation,presets});
  if(committed.ok)return presetJson({schemaVersion:1,presets},request.method==='POST'?201:200,FilterPresetsD1.filterPresetEtag(committed.generation));
  if(committed.reason==='conflict'){const fresh=await readD1PresetDocument(env);if(fresh.unavailable||fresh.error)return presetJson({error:'Filter presets storage unavailable'},503);return presetJson({error:'Filter presets changed',presets:fresh.presets},412,fresh.etag);}
  return presetJson({error:committed.reason==='writes_held'?'Filter presets are temporarily read-only':'Filter presets storage unavailable'},503);
 }
 // R2 branch. The marker was read at the start of the request; a hold may have been set since. Re-read it right before the PUT: a writer that passes this check
 // and is then delayed carries the R2 ETag it read, and the operator's fence write (runbook, "fence the R2 object") changes that ETag, so its PUT fails on the R2 condition.
 const again=await gate();
 if(again.state!==authority.state||again.writes==='held')return presetJson({error:again.state==='closed'?'Filter presets storage unavailable':'Filter presets are temporarily read-only'},503);
 const etag=await writePresetDocument(env,presets,ifMatch,key);
 if(!etag){const fresh=await readPresetDocument(env,key,normalize);return presetJson({error:'Filter presets changed',presets:fresh.presets||[]},412,fresh.etag);}
 return presetJson({schemaVersion:1,presets},request.method==='POST'?201:200,etag);
}
