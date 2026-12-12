// AIR-899 S5b-R R2: offline harness helpers for end-to-end dark-reader traversal (ADR 0243).
// Reuses `searchFilms` / `filmSearchResponse` unchanged — no second reader and no runtime surface.
// Touches no network, D1, R2, Cloudflare, flag, route or Access. A future scoped owner GO may bind
// these helpers to an authorized database handle; nothing here is that GO.
//
//   node scripts/film-search-r2-harness.mjs classes   — the pinned representative query-class registry
//
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FILM_SEARCH_WORK_BOUND,FILM_SEARCH_SET_MAX,searchFilms} from '../src/film-search-reader.js';

// Provisional engineering defaults — measured by R2, never product caps (ADR 0243 decision 4).
export const DEFAULT_OPTIONS=Object.freeze({workBound:FILM_SEARCH_WORK_BOUND,setMax:FILM_SEARCH_SET_MAX});

// Runaway guards for one authorized R2 harness run (GO may lower). Not latency product gates.
export const R2_CAPS=Object.freeze({
 pagesPerQuery:5000,
 pagesTotal:50000,
 rowsReadReportedTotal:50000000,
 msWallTotal:1800000,
});

// Representative classes required by the measurement runbook / AIR-899 R2 START. Query text for a live
// run is derived on the bound dataset (hot/rare posting or fixed selective filters) so evidence never
// needs a title; fixture offline tests supply concrete `q` values locally.
export const QUERY_CLASSES=Object.freeze([
 Object.freeze({id:'exact_name',sort:'relevance',mode:'text',intent:'tier-1 exact name match',needsQ:true,density:'selective'}),
 Object.freeze({id:'prefix_name',sort:'relevance',mode:'text',intent:'tier-2 name prefix',needsQ:true,density:'selective'}),
 Object.freeze({id:'substring_rare',sort:'relevance',mode:'text',intent:'tier-3 rare trigram / selective substring',needsQ:true,density:'rare'}),
 Object.freeze({id:'substring_dense',sort:'relevance',mode:'text',intent:'tier-3 dense trigram / dense substring',needsQ:true,density:'dense'}),
 Object.freeze({id:'short_tokens',sort:'relevance',mode:'text',intent:'short-token driver (every token < 3 chars)',needsQ:true,density:'mixed'}),
 Object.freeze({id:'browse',sort:'alphabetical',mode:'browse',intent:'full named browse walk',needsQ:false,density:'full'}),
 Object.freeze({id:'alphabetical_text',sort:'alphabetical',mode:'text',intent:'alphabetical with a text constraint',needsQ:true,density:'mixed'}),
 Object.freeze({id:'watchlist_filter',sort:'alphabetical',mode:'browse',intent:'selective watchlist filter (available domain)',needsQ:false,filters:Object.freeze({watchlist:'true'}),density:'selective'}),
]);

export function classesDigest(){
 return createHash('sha256').update(JSON.stringify(QUERY_CLASSES.map(c=>[c.id,c.sort,c.mode,c.intent,c.needsQ,c.density,c.filters||null]))).digest('hex');
}

export function inputForClass(klass,q){
 const input={sort:klass.sort,limit:25};
 if(klass.needsQ){
  if(typeof q!=='string'||!q)throw new Error('class '+klass.id+' requires a query string');
  input.q=q;
 }
 if(klass.filters)Object.assign(input,klass.filters);
 return input;
}

// Walk cursors to exhaustion (including empty continuations that still carry `next`).
export async function drainSearch(env,input,{deps={},options=DEFAULT_OPTIONS,pageLimit=R2_CAPS.pagesPerQuery}={}){
 const pages=[],items=[];
 let cursor=null;
 for(let guard=0;guard<pageLimit;guard+=1){
  const response=await searchFilms(env,{...input,cursor}, {...deps,options});
  if(response.http!==200)throw new Error('page http '+response.http+': '+JSON.stringify(response.body?.error||response.body));
  pages.push(response.body);
  items.push(...(response.body.items||[]).filter(item=>item.kind!=='identity'));
  cursor=response.body.next??null;
  if(!cursor)break;
  if(guard===pageLimit-1)throw new Error('page_cap:'+pageLimit);
 }
 return {
  pages,
  items,
  ids:items.map(item=>item.filmId),
  requests:pages.length,
  emptyContinuations:pages.filter(page=>page.next&&(page.items||[]).filter(item=>item.kind!=='identity').length===0).length,
 };
}

export function summarizePageWork(pages){
 const perPage=pages.map((page,index)=>{
  const work=page.work||{};
  return {
   index,
   plan:work.plan??null,
   empty:Boolean(page.next)&&((page.items||[]).filter(item=>item.kind!=='identity').length===0),
   workBound:Boolean(page.workBound),
   items:((page.items||[]).filter(item=>item.kind!=='identity')).length,
   statements:work.statements??null,
   roundTrips:work.roundTrips??null,
   rowsRead:work.rowsRead??null,
   driverRows:work.driverRows??null,
   probeStatements:work.probeStatements??null,
   hydrationStatements:work.hydrationStatements??null,
   selectivityStatements:work.selectivityStatements??null,
   latencyMs:work.latencyMs??null,
   selectivity:work.selectivity??null,
  };
 });
 const sum=(key)=>perPage.reduce((n,row)=>n+(Number.isFinite(row[key])?row[key]:0),0);
 return {
  pages:perPage.length,
  emptyContinuations:perPage.filter(row=>row.empty).length,
  totals:{
   statements:sum('statements'),
   roundTrips:sum('roundTrips'),
   rowsRead:sum('rowsRead'),
   driverRows:sum('driverRows'),
   probeStatements:sum('probeStatements'),
   hydrationStatements:sum('hydrationStatements'),
   selectivityStatements:sum('selectivityStatements'),
   latencyMs:sum('latencyMs'),
  },
  perPage,
 };
}

export function orderedParity(actualIds,expectedIds){
 const same=actualIds.length===expectedIds.length&&actualIds.every((id,i)=>id===expectedIds[i]);
 return {ok:same,actualCount:actualIds.length,expectedCount:expectedIds.length};
}

export function emitClasses(){
 return {
  notAGo:true,
  note:'Nothing here authorizes a production or shadow D1 call. See docs/evidence/architecture/air-899-s5b-r2-go-envelope-2026-12-12.md.',
  classesDigest:classesDigest(),
  defaults:DEFAULT_OPTIONS,
  caps:R2_CAPS,
  classes:QUERY_CLASSES,
 };
}

function main(argv){
 const [command]=argv;
 if(command==='classes'){
  console.log(JSON.stringify(emitClasses(),null,1));
  return 0;
 }
 console.error('usage: classes');
 return 2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
