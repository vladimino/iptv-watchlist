// AIR-233 / ADR 0039: the feature_flags MCP tool reads the registered Worker feature flags by name and nothing else.
// Absent and set flags, literal values only for known tokens, shape-only reports for anything else, validity, the
// effective mode from the consumer's own function, unmet requirements, no storage, no env enumeration, the Access
// boundary, and parity with docs/reference/feature-flags.md and the governance checker.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';
import {webcrypto} from 'node:crypto';
import {MemoryBucket} from './memory-bucket.mjs';

// AIR-1093 (ADR 0293): the moved operators and diagnostics are served by /mcp/ops, under the owner's identity and that path's audience.
const OPS_TOOLS=new Set(['discovery_workflow_rollover','epg_workflow_rollover','person_search_index_operator','taste_profile_store_operator','prediction_queue_overview','prediction_pending','prediction_film_diagnostics','epg_status','epg_pipeline_status','ratings_sync_status','feature_flags','film_localization_diagnose']);
const mcpPath=name=>OPS_TOOLS.has(name)?'/mcp/ops':'/mcp';
const TEAM='https://probe-team.cloudflareaccess.com';
const AUD='a1'.repeat(32);
const SITE='https://iptv.example';
const signing=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const fetches=[];
const WATCHLIST_HTML='<span class="js-watchlist-count">1</span><div data-component-class="LazyPoster" data-item-name="Heat (1995)" data-item-link="/film/heat-1995/" data-postered-identifier="{&quot;lid&quot;:&quot;film1&quot;}"></div>';
const FILM_HTML='<meta name="description" content="A crew plans a robbery."><span data-tmdb-id="1656"></span><script type="application/ld+json">{"name":"Heat","genre":"Crime","duration":"PT2H50M","director":{"name":"Michael Mann","sameAs":"https://letterboxd.com/director/michael-mann/"},"actor":[{"name":"Al Pacino","sameAs":"https://letterboxd.com/actor/al-pacino/"}]}</script>';
const FILMS_HTML='<span title="1&nbsp;films"></span><li class="griditem"><div data-postered-identifier=\'{&quot;lid&quot;:&quot;film1&quot;}\'></div></li>';
const xmltv=t=>new Date(t).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
const epgXml=()=>{const start=Date.now()+10*3600000;return `<tv><channel id="c1"><display-name>Кино</display-name></channel><programme channel="c1" start="${xmltv(start)}" stop="${xmltv(start+170*60000)}"><title>Heat (1995)</title></programme></tv>`;};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,atob,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console,setTimeout,ASSETS:{},
 fetch:async url=>{
  const href=String(url);fetches.push(href);
  if(href===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[publicJwk]});
  if(href==='https://letterboxd.com/fixture/watchlist/')return new Response(WATCHLIST_HTML);
  if(href==='https://letterboxd.com/film/heat-1995/')return new Response(FILM_HTML);
  if(href==='https://letterboxd.com/fixture/films/')return new Response(FILMS_HTML);
  if(href==='https://epg.test/guide.xml')return new Response(epgXml());
  if(href.startsWith('https://query.wikidata.org/sparql'))return Response.json({results:{bindings:[]}});
  throw new Error('Unexpected network access '+href);
 }});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/ratings-seed.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/feature-flags.js','src/mcp.js','src/continuation.js','src/worker.js']){
 vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
}
vm.runInContext(mcpPublicationSources(),context);
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function accessJwt(){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],exp:now+300,iat:now,iss:TEAM,email:'owner@example.test',sub:'owner-identity',type:'app'});
 const signature=await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input));
 return input+'.'+Buffer.from(signature).toString('base64url');
}
const jwt=await accessJwt();
const headers={'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt};
function env(){return {BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};}
const rpc=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
async function tool(environment,name,args,{assertion=jwt,execution={waitUntil(){}}}={}){
 const requestHeaders={...headers};
 if(assertion)requestHeaders['Cf-Access-Jwt-Assertion']=assertion;else delete requestHeaders['Cf-Access-Jwt-Assertion'];
 const response=await context.worker.fetch(new Request(SITE+mcpPath(name),{method:'POST',headers:requestHeaders,body:JSON.stringify(rpc(1,'tools/call',{name,arguments:args}))}),environment,execution);
 const body=await response.json();
 return {response,body};
}

const REGISTERED=['LIFECYCLE_LOCALIZATION','DISCOVERY_LEDGER_MODE','DISCOVERY_EXECUTOR','REMOVAL_RATING_LOOKUP','LETTERBOXD_DIARY_HISTORY','D1_ENRICHMENT_WRITE','D1_ENRICHMENT_WINDOW','D1_ENRICHMENT_BULK','MONITOR','EPG_CHANNEL_POLICY','MONITOR_TRANSPORT','EVENTS_PUBLICATION','AVAILABILITY_SOURCE_REFS','NOTIFICATIONS','FILM_SOURCE_REFRESH','PERSON_NAME_LINK_ENGLISH','PERSON_AUTO_MERGE','LETTERBOXD_ARCHIVE_IMPORT','PUBLISHED_EPG_PRUNE','PREDICTION_EXECUTOR','PREDICTION_EXECUTOR_SCOPE','PREDICTION_COLLECTION_BACKFILL','VIEW_INDEX_SOURCE','RATINGS_PIPELINE','SCORED_RESOLUTION','RATINGS_REFRESH','FINDS_TITLE_EXCLUSION','FINDS_WATCHED_MARK','PREDICTION_PROFILE_COMPATIBILITY','PREDICTION_VERSION_OBJECTS','FINGERPRINT_VERSION_OBJECTS','PREDICTION_FINGERPRINT_COMPATIBILITY','CATALOG_POSTER_HYDRATION','PREDICTION_MATERIALIZATION','LETTERBOXD_BASELINE_IMPORT','LETTERBOXD_FACTS'];
const SECRET='SECRET-CANARY-7f3a9c';
// An env that refuses enumeration and storage, and records every name read.
function guarded(values){
 const read=new Set();
 const bucket=new Proxy({},{get(){throw new Error('storage touched');}});
 const target={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:SECRET,LETTERBOXD_USERNAME:'owner-'+SECRET,EPG_XML_URL:'https://epg.test/'+SECRET,...values};
 const proxy=new Proxy(target,{get(object,key){if(typeof key==='string')read.add(key);return object[key];},ownKeys(){throw new Error('env enumerated');},getOwnPropertyDescriptor(){throw new Error('env enumerated');},has(object,key){if(typeof key==='string')read.add(key);return key in object;}});
 return {env:proxy,read};
}
async function flags(values,options){
 const guard=guarded(values);
 const {response,body}=await tool(guard.env,'feature_flags',{},options);
 return {response,body,report:body.result?.structuredContent,text:JSON.stringify(body),read:guard.read};
}
const entry=(report,name)=>report.flags.find(item=>item.name===name);

// tools/list: one read-only tool, no arguments.
const listed=await (await context.worker.fetch(new Request(SITE+'/mcp/ops',{method:'POST',headers,body:JSON.stringify(rpc(2,'tools/list',{}))}),env())).json();
const descriptor=listed.result.tools.find(item=>item.name==='feature_flags');
assert.ok(descriptor,'feature_flags is listed');
assert.equal(descriptor.annotations.readOnlyHint,true);
assert.equal(descriptor.annotations.openWorldHint,false);
assert.deepEqual(descriptor.inputSchema,{type:'object',properties:{},additionalProperties:false});

// 1. Nothing set: every registered flag is absent, valid, at its default; nothing else is read or returned.
const empty=await flags({});
assert.equal(empty.response.status,200);
assert.notEqual(empty.body.result.isError,true);
assert.deepEqual(empty.report.flags.map(item=>item.name),REGISTERED,'the registry, in order');
assert.equal(empty.report.registryVersion,1);
assert.equal(empty.report.source,'worker_env_bindings');
assert.equal(empty.report.storage,'not_accessed');
assert.equal(empty.report.sideEffects,'none');
assert.ok(Number.isFinite(Date.parse(empty.report.readAt)));
for(const item of empty.report.flags){
 assert.equal(item.state,'absent',item.name);assert.equal(item.raw,null,item.name);assert.equal(item.redacted,false,item.name);
 assert.equal(item.valid,true,item.name);assert.equal(item.issue,null,item.name);assert.equal(item.effective,item.default,item.name);
}
assert.deepEqual(empty.report.summary,{registered:REGISTERED.length,set:0,absent:REGISTERED.length,invalid:0,redacted:0});
assert.doesNotMatch(empty.text,new RegExp(SECRET),'no other binding leaks');
const allowedReads=new Set([...REGISTERED,'MCP_ACCESS_TEAM_DOMAIN','MCP_ACCESS_AUD','MCP_OPS_ACCESS_AUD','ADMIN_OWNER_EMAIL','BUCKET','then']);
for(const key of empty.read)assert.ok(allowedReads.has(key),'env read only by registered name: '+key);
assert.ok(!empty.read.has('TMDB_API_READ_ACCESS_TOKEN')&&!empty.read.has('LETTERBOXD_USERNAME')&&!empty.read.has('EPG_XML_URL'));

// 2. A production-like set, including retired tokens and the retired resolver switch.
const live=await flags({CATALOG_POSTER_HYDRATION:'off',PREDICTION_PROFILE_COMPATIBILITY:'selective',PREDICTION_FINGERPRINT_COMPATIBILITY:'selective',PREDICTION_VERSION_OBJECTS:'on',FINGERPRINT_VERSION_OBJECTS:'on',LETTERBOXD_FACTS:'on',FINDS_TITLE_EXCLUSION:'on',FINDS_WATCHED_MARK:'on',LIFECYCLE_LOCALIZATION:'on:programme,on:watchlist,on:epg',SCORED_RESOLUTION:'on',RATINGS_REFRESH:'on',DISCOVERY_LEDGER_MODE:'bounded'});
const l=name=>entry(live.report,name);
assert.deepEqual([l('PREDICTION_PROFILE_COMPATIBILITY').state,l('PREDICTION_PROFILE_COMPATIBILITY').raw,l('PREDICTION_PROFILE_COMPATIBILITY').retired,l('PREDICTION_PROFILE_COMPATIBILITY').issue,l('PREDICTION_PROFILE_COMPATIBILITY').effective],['set','selective',true,'retired',null],'the retired profile-rule switch is inert and the production selective is visible (ADR 0044)');
const fingerprintRule=l('PREDICTION_FINGERPRINT_COMPATIBILITY');
assert.deepEqual([fingerprintRule.state,fingerprintRule.raw,fingerprintRule.retired,fingerprintRule.valid,fingerprintRule.issue,fingerprintRule.effective],['set','selective',true,false,'retired',null],'the retired fingerprint rule switch is inert and the production selective is visible (ADR 0047)');
const fingerprintWriter=l('FINGERPRINT_VERSION_OBJECTS');
assert.deepEqual([fingerprintWriter.state,fingerprintWriter.raw,fingerprintWriter.retired,fingerprintWriter.valid,fingerprintWriter.issue,fingerprintWriter.effective],['set','on',true,false,'retired',null],'the retired fingerprint writer switch is inert and the production on is visible (ADR 0046)');
assert.deepEqual([l('DISCOVERY_LEDGER_MODE').state,l('DISCOVERY_LEDGER_MODE').raw,l('DISCOVERY_LEDGER_MODE').retired,l('DISCOVERY_LEDGER_MODE').valid,l('DISCOVERY_LEDGER_MODE').issue,l('DISCOVERY_LEDGER_MODE').effective],['set','bounded',true,false,'retired',null],'the retired ledger-mode switch is inert and a leftover bounded is visible (ADR 0156)');
assert.match(l('DISCOVERY_LEDGER_MODE').note,/inert/);
const mark=l('FINDS_WATCHED_MARK');
assert.deepEqual([mark.state,mark.raw,mark.retired,mark.valid,mark.issue,mark.effective],['set','on',true,false,'retired',null],'the retired watched-mark switch is inert and the production on is visible (ADR 0042)');
const localization=l('LIFECYCLE_LOCALIZATION');
assert.deepEqual([localization.raw,localization.valid,localization.issue,localization.effective,localization.scope],['on:programme,on:watchlist,on:epg',false,'retired_tokens','off','metadata'],'retired tokens are shown literally and are inert');
const retired=l('SCORED_RESOLUTION');
assert.deepEqual([retired.state,retired.raw,retired.retired,retired.valid,retired.issue,retired.effective],['set','on',true,false,'retired',null],'a stale retired binding is visible');
const ratings=l('RATINGS_REFRESH');
assert.deepEqual([ratings.state,ratings.raw,ratings.retired,ratings.valid,ratings.issue,ratings.effective],['set','on',true,false,'retired',null],'the retired ratings refresh switch is inert and a stale on is visible (ADR 0040)');
const exclusion=l('FINDS_TITLE_EXCLUSION');
assert.deepEqual([exclusion.state,exclusion.raw,exclusion.retired,exclusion.valid,exclusion.issue,exclusion.effective],['set','on',true,false,'retired',null],'the retired Finds exclusion switch is inert and the production on is visible (ADR 0041)');
const writer=l('PREDICTION_VERSION_OBJECTS');
assert.deepEqual([writer.state,writer.raw,writer.retired,writer.valid,writer.issue,writer.effective],['set','on',true,false,'retired',null],'the retired prediction version writer switch is inert and the production on is visible (ADR 0045)');
const posters=l('CATALOG_POSTER_HYDRATION');
assert.deepEqual([posters.state,posters.raw,posters.retired,posters.valid,posters.issue,posters.effective],['set','off',true,false,'retired',null],'the retired poster hydration switch is inert and the production off is visible (ADR 0048)');
const facts=l('LETTERBOXD_FACTS');
assert.deepEqual([facts.state,facts.raw,facts.retired,facts.valid,facts.issue,facts.effective],['set','on',true,false,'retired',null],'the retired facts switch is inert and the production on is visible (ADR 0054)');
assert.deepEqual(live.report.summary,{registered:REGISTERED.length,set:12,absent:REGISTERED.length-12,invalid:12,redacted:0});

const notifications=entry((await flags({NOTIFICATIONS:'on'})).report,'NOTIFICATIONS');
assert.deepEqual([notifications.state,notifications.raw,notifications.retired,notifications.valid,notifications.issue,notifications.effective],['set','on',true,false,'retired',null],'the retired Notification Center switch is inert and the production on is visible (AIR-1142)');

// 3. No leakage: a value outside the known tokens is reported by shape only.
const leaky=await flags({D1_ENRICHMENT_WRITE:'sk-'+SECRET,LETTERBOXD_FACTS:'On',LETTERBOXD_DIARY_HISTORY:{token:SECRET},LIFECYCLE_LOCALIZATION:'on:metadata,'+SECRET,DISCOVERY_LEDGER_MODE:'bounded ',REMOVAL_RATING_LOOKUP:'on'.repeat(150)});
assert.doesNotMatch(leaky.text,new RegExp(SECRET),'a value outside the known tokens never leaves the Worker');
const k=name=>entry(leaky.report,name);
assert.deepEqual([k('D1_ENRICHMENT_WRITE').raw,k('D1_ENRICHMENT_WRITE').redacted,k('D1_ENRICHMENT_WRITE').shape,k('D1_ENRICHMENT_WRITE').issue,k('D1_ENRICHMENT_WRITE').effective,k('D1_ENRICHMENT_WRITE').retired],[null,true,{type:'string',length:('sk-'+SECRET).length},'retired',null,true]);
assert.deepEqual([k('LETTERBOXD_FACTS').raw,k('LETTERBOXD_FACTS').redacted,k('LETTERBOXD_FACTS').issue,k('LETTERBOXD_FACTS').effective],[null,true,'retired',null],'a near miss of a retired switch is redacted, not echoed');
assert.deepEqual([k('LETTERBOXD_DIARY_HISTORY').raw,k('LETTERBOXD_DIARY_HISTORY').shape,k('LETTERBOXD_DIARY_HISTORY').issue,k('LETTERBOXD_DIARY_HISTORY').effective,k('LETTERBOXD_DIARY_HISTORY').retired],[null,{type:'object'},'retired',null,true],'a non-string on the retired diary switch is redacted and inert');
assert.deepEqual([k('LIFECYCLE_LOCALIZATION').raw,k('LIFECYCLE_LOCALIZATION').issue,k('LIFECYCLE_LOCALIZATION').effective],[null,'unrecognized_tokens','on'],'an unknown token redacts the whole list; the recognized token still decides');
assert.deepEqual([k('DISCOVERY_LEDGER_MODE').raw,k('DISCOVERY_LEDGER_MODE').issue,k('DISCOVERY_LEDGER_MODE').effective,k('DISCOVERY_LEDGER_MODE').retired],['bounded ','retired',null,true],'a leftover padded token is shown and inert');
assert.deepEqual([k('REMOVAL_RATING_LOOKUP').raw,k('REMOVAL_RATING_LOOKUP').shape,k('REMOVAL_RATING_LOOKUP').issue,k('REMOVAL_RATING_LOOKUP').effective,k('REMOVAL_RATING_LOOKUP').retired],[null,{type:'string',length:300},'retired',null,true],'an over-long value on the retired lookup switch is shape only and inert');
assert.equal(leaky.report.summary.redacted,5);
// No registered flag trims. A padded on is shown and is not the effective mode.
const padded=entry((await flags({D1_ENRICHMENT_WRITE:' on '})).report,'D1_ENRICHMENT_WRITE');
assert.deepEqual([padded.raw,padded.valid,padded.issue,padded.effective,padded.retired],[' on ',false,'retired',null,true]);
const kept=entry((await flags({D1_ENRICHMENT_WRITE:'on'})).report,'D1_ENRICHMENT_WRITE');
assert.deepEqual([kept.raw,kept.valid,kept.issue,kept.effective],['on',false,'retired',null],'a leftover on does not select a mode');
for(const name of ['D1_ENRICHMENT_WINDOW','D1_ENRICHMENT_BULK']){
 const absent=entry(empty.report,name);
 assert.deepEqual([absent.state,absent.valid,absent.issue,absent.effective,absent.default,absent.modes,absent.retired],['absent',true,null,null,null,[],true],name+' is inert when absent');
 const set=entry((await flags({[name]:'on'})).report,name);
 assert.deepEqual([set.state,set.raw,set.valid,set.issue,set.effective,set.default,set.modes,set.retired],['set','on',false,'retired',null,null,[],true],name+' is visibly set but cannot select a production path');
 const malformed=entry((await flags({[name]:'enabled'})).report,name);
 assert.deepEqual([malformed.state,malformed.raw,malformed.redacted,malformed.valid,malformed.issue,malformed.effective,malformed.retired],['set',null,true,false,'retired',null,true],name+' redacts an unknown value and stays inert');
}

// AIR-366: MONITOR is a permanent on/off gate. The retired dry token is not a mode: it is reported invalid and the effective mode is off.
{
 const retiredDry=entry((await flags({MONITOR:'dry'})).report,'MONITOR');
 assert.deepEqual([retiredDry.raw,retiredDry.redacted,retiredDry.valid,retiredDry.issue,retiredDry.effective,retiredDry.modes],[null,true,false,'unrecognized','off',['off','on']],'dry is not a MONITOR mode any more and fails closed to off');
 for(const [value,mode] of [['on','on'],['off','off']]){const item=entry((await flags({MONITOR:value})).report,'MONITOR');assert.deepEqual([item.valid,item.effective],[true,mode],value);}
 assert.deepEqual([entry((await flags({})).report,'MONITOR').effective,entry((await flags({MONITOR:'On'})).report,'MONITOR').effective],['off','off'],'absent and a near miss are off');
}

// 4. Requirements on other flags.
const unmet=await flags({LETTERBOXD_BASELINE_IMPORT:'on',PREDICTION_MATERIALIZATION:'on'});
// The retired materialization switch reports no requirement and no mode (ADR 0050).
{const item=entry(unmet.report,'PREDICTION_MATERIALIZATION');assert.deepEqual([item.retired,item.issue,item.effective,item.requires],[true,'retired',null,undefined]);}
// The retired baseline import switch reports no requirement and no mode either (ADR 0053); no active flag has a requirement now.
{const item=entry(unmet.report,'LETTERBOXD_BASELINE_IMPORT');assert.deepEqual([item.retired,item.issue,item.effective,item.requires],[true,'retired',null,undefined]);}
assert.deepEqual(unmet.report.flags.filter(item=>item.requires).map(item=>item.name),[]);


// 5. Parity: the effective mode is what each consumer computes, for every value shape.
const consumer={
 LIFECYCLE_LOCALIZATION:'metadataLocalizationMode(env)',
};
const samples=[undefined,'',' ','on','inline','separate',' separate','separate ','Separate','SEPARATE',' on','on ','On','ON','off','selective','Selective','strict','bounded','frozen','full','external','workflow','Workflow','x',1,true,null,{},'on:metadata','shadow:metadata','on:metadata,shadow:metadata','shadow:metadata,on:metadata','on:epg','on:metadata,on:epg'];
const reportOf=vm.runInContext('featureFlagReport',context);
for(const [name,expression] of Object.entries(consumer)){
 const compute=vm.runInContext('env=>'+expression,context);
 for(const value of samples){const environment={[name]:value};assert.equal(entry(reportOf(environment),name).effective,compute(environment),name+' = '+JSON.stringify(value));}
}
// The retired facts switch (ADR 0055), the retired ratings pipeline switch (ADR 0074), the retired diary switch (ADR 0075)
// and the removed candidate-discovery switch (ADR 0082) have no reader left. The last one is not in the registry.
for(const file of fs.readdirSync('src',{recursive:true}).filter(name=>name.endsWith('.js'))){
 const source=fs.readFileSync('src/'+file,'utf8');
 assert.doesNotMatch(source,/env\??\.LETTERBOXD_FACTS/,'src/'+file+' does not read LETTERBOXD_FACTS');
 assert.doesNotMatch(source,/env\??\.RATINGS_PIPELINE/,'src/'+file+' does not read RATINGS_PIPELINE');
 assert.doesNotMatch(source,/env\??\.LETTERBOXD_DIARY_HISTORY/,'src/'+file+' does not read LETTERBOXD_DIARY_HISTORY');
 assert.doesNotMatch(source,/env\??\.REMOVAL_RATING_LOOKUP/,'src/'+file+' does not read REMOVAL_RATING_LOOKUP');
 assert.doesNotMatch(source,/CANDIDATE_DISCOVERY|candidateDiscoveryMode|candidateSearchVariants|collectVariantProposals/,'src/'+file+' does not read or plan candidate discovery');
}
for(const value of samples){const item=entry(reportOf({LETTERBOXD_FACTS:value}),'LETTERBOXD_FACTS');assert.equal(item.effective,null);}
for(const value of samples){const item=entry(reportOf({RATINGS_PIPELINE:value}),'RATINGS_PIPELINE');assert.equal(item.effective,null);assert.equal(item.retired,true);}
for(const value of samples){const item=entry(reportOf({LETTERBOXD_DIARY_HISTORY:value}),'LETTERBOXD_DIARY_HISTORY');assert.equal(item.effective,null);assert.equal(item.retired,true);assert.equal(item.valid,value===undefined);assert.equal(item.issue,value===undefined?null:'retired');}
for(const value of samples){const item=entry(reportOf({REMOVAL_RATING_LOOKUP:value}),'REMOVAL_RATING_LOOKUP');assert.equal(item.effective,null);assert.equal(item.retired,true);assert.equal(item.valid,value===undefined);assert.equal(item.issue,value===undefined?null:'retired');}
for(const value of samples){const item=entry(reportOf({DISCOVERY_LEDGER_MODE:value}),'DISCOVERY_LEDGER_MODE');assert.equal(item.effective,null);assert.equal(item.retired,true);assert.equal(item.valid,value===undefined);assert.equal(item.issue,value===undefined?null:'retired');}

// 6. Registry parity with the maintained reference and the governance checker.
const reference=fs.readFileSync('docs/reference/feature-flags.md','utf8');
const contract=reference.slice(reference.indexOf('## Configuration contract'),reference.indexOf('### Interactions'));
const documented=[...contract.matchAll(/^\| `([A-Z0-9_]+)` \|/gm)].map(match=>match[1]);
const RETIRED=['DISCOVERY_LEDGER_MODE','REMOVAL_RATING_LOOKUP','LETTERBOXD_DIARY_HISTORY','RATINGS_PIPELINE','SCORED_RESOLUTION','RATINGS_REFRESH','FINDS_TITLE_EXCLUSION','FINDS_WATCHED_MARK','PREDICTION_PROFILE_COMPATIBILITY','PREDICTION_VERSION_OBJECTS','FINGERPRINT_VERSION_OBJECTS','PREDICTION_FINGERPRINT_COMPATIBILITY','CATALOG_POSTER_HYDRATION','PREDICTION_MATERIALIZATION','LETTERBOXD_BASELINE_IMPORT','LETTERBOXD_FACTS'];
assert.deepEqual(documented,REGISTERED.filter(name=>!RETIRED.includes(name)),'every active registered flag is in the contract table, in order');
for(const name of RETIRED)assert.match(reference,new RegExp('`'+name+'`[^\\n]*retired'),name+' is documented as retired');
assert.match(reference,/`feature_flags`/,'the reference names the readout tool');
const checker=fs.readFileSync('scripts/check-documentation-governance.mjs','utf8');
for(const name of JSON.parse(checker.match(/const flagNames\s*=\s*(\[[^\]]*\])/)[1].replace(/'/g,'"')))assert.ok(REGISTERED.includes(name),'checker flag '+name+' is registered');
assert.match(fs.readFileSync('docs/reference/api/mcp.md','utf8'),/\| `feature_flags` \| no \|/);

// 7. Boundary: arguments refused, Access JWT required, works without a bucket binding.
const withArgs=await tool(guarded({}).env,'feature_flags',{name:'TMDB_API_READ_ACCESS_TOKEN'});
assert.equal(withArgs.body.result.isError,true);
assert.match(withArgs.body.result.content[0].text,/no arguments/);
assert.doesNotMatch(JSON.stringify(withArgs.body),new RegExp(SECRET));
assert.equal((await tool(guarded({}).env,'feature_flags',{},{assertion:null})).response.status,403,'behind the Access JWT');
const bare=await tool({MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',LETTERBOXD_FACTS:'on'},'feature_flags',{});
assert.equal(entry(bare.body.result.structuredContent,'LETTERBOXD_FACTS').state,'set','answers without a bucket binding');
assert.doesNotMatch(fs.readFileSync('src/feature-flags.js','utf8'),/Object\.(keys|entries|getOwnPropertyNames)\(env|for\s*\(\s*const\s+\w+\s+in\s+env/,'the readout never enumerates env');

console.log('Feature flags (ADR 0039): feature_flags lists the registered flags absent and set, literal values only for known tokens, shape-only reports for secrets, near misses, objects and over-long values, retired tokens and selectors including the inert enrichment window and bulk selectors, unmet requirements, effective modes equal to every active consumer, registry parity with the reference and the checker, no storage, no env enumeration, arguments refused and the Access JWT required passed');

// AIR-558: the ADR 0183 view index read selector is retired. Whatever the binding holds, the flag reports retired with no effective mode; absence is the target state.
{
 const selector=async value=>(await flags(value===undefined?{}:{VIEW_INDEX_SOURCE:value})).report.flags.find(item=>item.name==='VIEW_INDEX_SOURCE');
 const absent=await selector(undefined);
 assert.deepEqual([absent.state,absent.valid,absent.issue,absent.effective],['absent',true,null,null],'absent is the target state and has no effective mode');
 for(const value of ['d1','r2']){const item=await selector(value);assert.deepEqual([item.state,item.raw,item.valid,item.issue,item.effective],['set',value,false,'retired',null],value+' is retired and inert');}
 for(const bad of ['D1',' d1','on','d1,r2','']){const item=await selector(bad);assert.equal(item.effective,null,JSON.stringify(bad)+' has no effective mode');}
}

// AIR-565: the Channel policy switch is retired: any value (or none) is inert, `on` and `off` alike, and the readback of an absent binding shows retired.
{
 const policy=async value=>(await flags(value===undefined?{}:{EPG_CHANNEL_POLICY:value})).report.flags.find(item=>item.name==='EPG_CHANNEL_POLICY');
 const absent=await policy(undefined);
 assert.deepEqual([absent.state,absent.valid,absent.issue,absent.effective,absent.retired],['absent',true,null,null,true],'absent reads back retired and inert');
 for(const value of ['on','off']){const item=await policy(value);assert.deepEqual([item.state,item.raw,item.valid,item.issue,item.effective],['set',value,false,'retired',null],value+' is retired and inert');}
}

// AIR-799: EVENTS_PUBLICATION is retired after C2. Any leftover value, including the Discovery hour-interval grammar, is inert and admits nothing.
{
 const publication=async value=>(await flags(value===undefined?{}:{EVENTS_PUBLICATION:value})).report.flags.find(item=>item.name==='EVENTS_PUBLICATION');
 const absent=await publication(undefined);
 assert.deepEqual([absent.state,absent.valid,absent.issue,absent.effective,absent.retired],['absent',true,null,null,true],'absent reads back retired and inert');
 for(const value of ['on','off']){const item=await publication(value);assert.deepEqual([item.state,item.raw,item.valid,item.issue,item.effective],['set',value,false,'retired',null],value+' is retired and inert');}
 const leftover=await publication('off:20261129T01-');
 assert.deepEqual([leftover.state,leftover.raw,leftover.valid,leftover.issue,leftover.effective,leftover.retired],['set','off:20261129T01-',false,'retired',null,true],'leftover hour-interval grammar is shown literally and admits nothing');
}
