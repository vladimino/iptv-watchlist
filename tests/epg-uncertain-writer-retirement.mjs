// AIR-871: the EPG commit no longer writes the R2 object `uncertain.json` (no reader). Both commit branches are exercised:
// the unsealed commit end to end through `/api/sync/epg`, and the `publish` step of the sealed one. The uncertainty the
// scan computes and reports is unchanged, and a failing write of a remaining object still fails the commit. Offline only.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,H} from './ratings-harness.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import {installArchiveHeadStandin} from '../scripts/discovery-archive-head-standin.mjs';

const T0=Date.parse('2026-10-31T08:00:00.000Z');
const OLD={updatedAt:'2026-10-30T08:00:00.000Z',items:[{title:'historical'}]};
const WATCHLIST='<span class="js-watchlist-count">1</span><div data-component-class="LazyPoster" data-item-name="Heat (1995)" data-item-link="/film/heat-1995/" data-postered-identifier="{&quot;lid&quot;:&quot;film1&quot;}"></div>';
const FILM='<meta name="description" content="A crew plans a robbery."><span data-tmdb-id="1656"></span><script type="application/ld+json">{"name":"Heat","genre":"Crime","duration":"PT2H50M","director":{"name":"Michael Mann","sameAs":"https://letterboxd.com/director/michael-mann/"},"actor":[{"name":"Al Pacino","sameAs":"https://letterboxd.com/actor/al-pacino/"}]}</script>';
const xmltv=t=>new Date(t).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
const programme=(title,start,minutes)=>`<programme channel="c1" start="${xmltv(start)}" stop="${xmltv(start+minutes*60000)}"><title>${title}</title></programme>`;
// One matching broadcast and one whose title year conflicts with the watchlist film: an uncertain match.
const EPG=()=>`<tv><channel id="c1"><display-name>Кино</display-name></channel>${programme('Heat (1995)',T0+10*H,170)}${programme('Heat (1960)',T0+20*H,100)}</tv>`;

// 1. The unsealed commit branch.
async function commit(failKey=null){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 net.watchlist=WATCHLIST;net.films.set('https://letterboxd.com/film/heat-1995/',FILM);net.epg=EPG;
 bucket.set('uncertain.json',OLD);
 const ctx=loadContext({net,clock,FakeDate,crypto});
 installArchiveHeadStandin(ctx);
 const env=baseEnv(bucket,{});
 // No channel policy: every channel is `discover`, so the scan records uncertain matches.
 ctx.loadEpgChannelPolicy=async()=>({mode:'off',map:null});
 const execution={waitUntil(){},exports:{DiscoveryContinuation:{async fetch(){return Response.json({ok:true});}}}};
 const post=async(path,body)=>{const response=await ctx.worker.fetch(new Request('https://iptv.example'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env,execution);return {status:response.status,body:await response.json()};};
 bucket.hooks.beforePut=async key=>{if(key===failKey)throw new Error('put refused: '+key);};
 const start=await post('/api/sync/start',{});
 let last=start;
 for(let i=0;i<4;i++){last=await post(start.body.stage==='metadata'&&i===0?'/api/sync/metadata':'/api/sync/epg',{runId:start.body.runId});if(last.status!==200||last.body.stage==='complete'&&i>0)break;}
 return {bucket,last};
}
{
 const {bucket,last}=await commit();
 assert.equal(last.status,200);assert.equal(last.body.stage,'complete');
 assert.equal(bucket.writes().some(item=>item.key==='uncertain.json'),false,'no put or delete of uncertain.json');
 assert.deepEqual(bucket.value('uncertain.json'),OLD,'the existing object is left as it is');
 const report=bucket.value('programme.json');
 assert.equal(report.stats.uncertain,1,'the uncertainty is still computed and reported');
 assert.equal(report.stats.broadcasts,1);
 assert.ok(bucket.value('watchlist.json').films.length===1,'the watchlist is still written');
}
for(const key of ['programme.json','watchlist.json','sync.json']){
 const {bucket,last}=await commit(key);
 assert.ok(last.status>=400||last.body.stage!=='complete',key+': a failed put does not complete the run: '+JSON.stringify(last));
 assert.equal(bucket.writes().some(item=>item.key==='uncertain.json'),false,key);
}

// 2. The sealed commit branch: the `publish` step, whose `intent` unit held the writer.
{
 const context=loadWorker();
 const objects=new Map(),puts=[];let refuse=null,published=false,intents=0;
 const env={BUCKET:{
  async put(key,value){if(key===refuse)throw new Error('put refused: '+key);puts.push(key);objects.set(key,String(value));return {etag:'e'+puts.length};},
  async get(key){return objects.has(key)?{etag:'e',text:async()=>objects.get(key),json:async()=>JSON.parse(objects.get(key))}:null;},
  async head(key){return objects.has(key)?{etag:'e'}:null;},
  async delete(key){objects.delete(key);},
 }};
 const report={runId:'run-u',updatedAt:'2026-11-06T10:00:00.000Z',films:[],watchlistCount:0,stats:{uncertain:1}};
 objects.set('epg/seal/run-u/payload.json',JSON.stringify({report,watchlist:{films:[{id:'w1'}]},uncertain:[{title:'Heat',reason:'ambiguous'}],fence:'f0',expectedProgrammeRunId:'run-old'}));
 let programmeSeen=null;
 context.PublishedEpg={
  async currentGeneration(){return published?{programmeRunId:'run-u',phase:'published',fence:'f1'}:{programmeRunId:'run-old',phase:'published',fence:'f0'};},
  async publishGeneration(_env,input){published=true;programmeSeen=input.programme;return {ok:true};},
  // The mirrors never succeed, so the intent unit writes the root watchlist itself.
  async writeMirrors(){return false;},
 };
 context.copyEpgGeneration=async()=>{};
 context.queueCommittedDiscovery=async()=>{intents++;};
 context.epgMayWriteWatchlistRoot=async()=>true;
 const run={runId:'run-u',stage:'seal',seal:{jobId:'j',phase:'publish'},watchlist:[]};
 const step=()=>vm.runInContext('sealPublishStep',context)(env,run,null);
 await step();await step();
 refuse='watchlist.json';
 await assert.rejects(step,/put refused: watchlist\.json/,'the failing write of the intent unit still fails the step');
 assert.equal(run.seal.phase,'publish');
 refuse=null;
 await step();
 assert.equal(run.seal.phase,'finalize');assert.equal(intents,2);
 assert.equal(JSON.stringify(programmeSeen.stats),JSON.stringify(report.stats),'the published report is unchanged');
 assert.ok(puts.includes('watchlist.json'));
 assert.equal(puts.includes('uncertain.json'),false,'the publish step puts no uncertain.json');
}

console.log('epg-uncertain-writer-retirement: neither EPG commit branch writes uncertain.json; uncertainty and failure semantics are unchanged');
