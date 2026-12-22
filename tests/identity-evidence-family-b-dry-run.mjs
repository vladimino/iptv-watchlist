import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-622: the read-only dry-run operator of family (b) (scripts/identity-evidence-family-b-dry-run.mjs), offline: a scratch sqlite database built from the real migration chain behind a fake D1 REST
// endpoint and a fake R2 S3 endpoint, both driven through the REAL production wrapper (`run`). No network, no credential value, no production access.
//  - arguments never echo a token; the acquisition and its fail-closed cases; strict D1 reads (a missing result array, a missing COUNT row, a malformed marker, a stalled page);
//  - the R2 target is pinned (account, bucket `iptv`, canonical endpoint) before the first request; no retry; two complete scoped listings with pagination and one GET per object, counted;
//  - paging attacks (a repeated cursor, a broken chain, a truncated Contents, a KeyCount mismatch), 503 and a network failure with exactly one request;
//  - the output files: capture first and always, the import artifact ONLY for a candidate, a diagnostic plan otherwise (no digest), mode 600, a write failure stops;
//  - the report is closed over arbitrary source text (an unknown writer or status never reaches it, and stays in the private capture).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {parseArgs,acquireAndPlan,sanitize,run,describeFailure,r2Source,strictBinding,r2Credentials,PRODUCTION_R2_ENDPOINT} from '../scripts/identity-evidence-family-b-dry-run.mjs';
import {R2_ACTION_PREFIX,readFamilyBSources} from '../src/identity-evidence-family-b.js';
import {ControlledError,UsageError} from '../scripts/letterboxd-claim-cohort-preflight-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from '../scripts/published-epg-production.mjs';

const NEW='0044_identity_evidence_reconstruction_import.sql';
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chain=files.slice(0,files.indexOf(NEW)+1);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-family-b-dry-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text,json=false)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const ok=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const template=path.join(root,'template.sqlite');
ok(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
ok(template,"UPDATE discovery_authority SET mode='d1',cutover='open',generation=5 WHERE id=1");
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
let n=0;
const database=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const argv=(...rest)=>['node','script',...rest];

// ---- fixtures ----
const OBS='film secret-title|2000';
const KEY=R2_ACTION_PREFIX+'req-r2-1.json';
const record=(id='req-r2-1',observation=OBS)=>({schemaVersion:1,kind:'discovery_identity_action',idempotencyKey:id,state:'succeeded',command:{effect:'reject',tmdbId:'555'},provenance:{observationKey:observation},
 receipt:{state:'succeeded',outcomes:[{id:observation,outcome:'written'}]},issued:{confirmedAt:'2026-11-01T00:00:00.000Z'},finishedAt:'2026-11-01T00:01:00.000Z'});
const history=(file,observation,writer,payload,revision=1)=>ok(file,'INSERT INTO discovery_decision_history (observation_key,revision,generation,written_at,writer,payload_json) VALUES ('+[lit(observation),revision,1,lit('2026-11-02T00:00:00.000Z'),lit(writer),lit(JSON.stringify(payload))].join(',')+')');
const seed=file=>history(file,'film other|1999','resolver_chunk',{status:'verified',identitySource:'tmdb_detail',tmdbId:100,checkedAt:'2026-11-01T00:00:00.000Z'});

// ---- 1. arguments never echo a token ----
assert.throws(()=>parseArgs(argv()),/--out/);
assert.throws(()=>parseArgs(argv('--out')),/needs a path/);
assert.throws(()=>parseArgs(argv('--out','x','--run-id','bad id')),/--run-id/);
assert.throws(()=>parseArgs(argv('--out','x','--run-id')),/--run-id/,'a missing value is not the string undefined');
{
 const sentinel='--private-sentinel-token';
 let error;try{parseArgs(argv('--out','x',sentinel));}catch(caught){error=caught;}
 assert.ok(error instanceof UsageError);assert.ok(!error.message.includes('sentinel'),'an unknown option is never echoed');assert.ok(!describeFailure(error).includes('sentinel'));
 let bad;try{parseArgs(argv('--out','x','--run-id','sentinel value'));}catch(caught){bad=caught;}
 assert.ok(!bad.message.includes('sentinel'));
}
assert.deepEqual(parseArgs(argv('--out','/tmp/x')),{out:'/tmp/x',runId:null,acceptR2Residual:false,replay:null},'the R2 residual is never accepted by default');
assert.equal(parseArgs(argv('--out','/tmp/x','--accept-r2-residual','--run-id','r1')).acceptR2Residual,true);

// ---- 2. a fake world: D1 REST over sqlite, R2 S3 over memory ----
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'token-not-real',R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,R2_SNAPSHOT_ACCESS_KEY_ID:'key-not-real',R2_SNAPSHOT_SECRET_ACCESS_KEY:'secret-not-real'};
function world({file,objects={[KEY]:{etag:'e1',body:JSON.stringify(record())}},pageSize=1000,d1=null,r2=null}={}){
 const counts={d1:0,list:0,get:0,other:0};
 const fetchImpl=async(url,init={})=>{
  const target=new URL(url);const method=String(init.method||'GET').toUpperCase();
  if(target.hostname==='api.cloudflare.com'){
   counts.d1++;
   if(method==='GET')return new Response(JSON.stringify({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME}}),{status:200});
   const sql=JSON.parse(init.body).sql;
   const out=sqlite(file,sql,true);assert.equal(out.status,0,out.stderr);
   let rows=out.stdout.trim()?JSON.parse(out.stdout):[];
   const custom=d1?.(sql,counts.d1,rows);
   if(custom instanceof Response)return custom;
   if(Array.isArray(custom))rows=custom;
   return new Response(JSON.stringify({success:true,result:[{success:true,results:rows,meta:{rows_read:rows.length,rows_written:0,changed_db:false}}]}),{status:200});
  }
  if(target.hostname.endsWith('.r2.cloudflarestorage.com')){
   const custom=r2?.(target,method,counts);if(custom)return custom;
   const parts=target.pathname.split('/').filter(Boolean);
   if(parts.length===1&&target.searchParams.get('list-type')==='2'){
    counts.list++;
    const keys=Object.keys(objects).filter(key=>key.startsWith(target.searchParams.get('prefix')||'')).sort();
    const start=Number(target.searchParams.get('continuation-token')||0);const slice=keys.slice(start,start+pageSize);const more=start+pageSize<keys.length;
    const xml='<ListBucketResult><IsTruncated>'+more+'</IsTruncated><KeyCount>'+slice.length+'</KeyCount>'+(more?'<NextContinuationToken>'+(start+pageSize)+'</NextContinuationToken>':'')
     +slice.map(key=>'<Contents><Key>'+key+'</Key><Size>'+objects[key].body.length+'</Size><ETag>&quot;'+objects[key].etag+'&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>').join('')+'</ListBucketResult>';
    return new Response(xml,{status:200});
   }
   if(parts.length>=2){
    counts.get++;
    const key=decodeURIComponent(parts.slice(1).join('/'));const object=objects[key];
    if(!object)return new Response('',{status:404});
    const match=new Headers(init.headers).get('if-match');
    if(match&&match.replace(/"/g,'')!==object.etag)return new Response('',{status:412});
    return new Response(object.body,{status:200,headers:{etag:'"'+object.etag+'"','content-length':String(Buffer.byteLength(object.body))}});
   }
  }
  counts.other++;throw new Error('unexpected request');
 };
 return {fetchImpl,counts};
}
const outputs=()=>path.join(root,'out-'+(n++));
const exec=async(options={},env=ENV,extra=[])=>{
 const w=world(options);const prefix=outputs();const logged=[];
 const report=await run({argv:argv('--out',prefix,...extra),env,fetchImpl:w.fetchImpl,log:text=>logged.push(text)});
 return {report,prefix,counts:w.counts,logged,w};
};
const mode=file=>fs.statSync(file).mode&0o777;

// ---- 3. a complete candidate: files, exact digest, mode 600, counted requests ----
{
 const file=database();seed(file);
 const result=await exec({file,pageSize:1,objects:{[KEY]:{etag:'e1',body:JSON.stringify(record())},[R2_ACTION_PREFIX+'z-nonterminal.json']:{etag:'e2',body:JSON.stringify({schemaVersion:9})}}},ENV,['--accept-r2-residual']);
 assert.equal(result.report.decision,'manifest_candidate');assert.match(result.report.digest,/^[0-9a-f]{64}$/);
 assert.deepEqual([result.counts.list,result.counts.get],[4,2],'two complete listings of two pages each, one GET per object, no retry');
 assert.deepEqual(result.report.r2Calls,{list:4,head:0,get:2});
 const manifest=JSON.parse(fs.readFileSync(result.prefix+'.manifest.json','utf8'));
 assert.equal(manifest.kind,'family_b_import_manifest');assert.equal(manifest.digest,result.report.digest,'the artifact carries exactly the published digest');
 assert.equal(mode(result.prefix+'.manifest.json'),0o600);assert.equal(mode(result.prefix+'.capture.json'),0o600);
 assert.ok(!fs.existsSync(result.prefix+'.diagnostic-plan.json'));
 const capture=JSON.parse(fs.readFileSync(result.prefix+'.capture.json','utf8'));assert.equal(capture.sources.r2Objects.length,2);assert.ok(capture.coverage.complete);
 const text=JSON.stringify(result.report);
 for(const secret of ['secret-title','req-r2-1',KEY,'film other','"555"','token-not-real','secret-not-real'])assert.ok(!text.includes(secret),'the report must not carry '+secret);
 assert.equal(result.logged.length,1);
}

// ---- 4. no_import: the artifact is NOT import-shaped ----
{
 // Without the residual acceptance every R2 record is an exclusion: a diagnostic plan, no digest, no manifest file.
 const file=database();seed(file);
 const refused=await exec({file});
 assert.equal(refused.report.decision,'no_import');assert.equal(refused.report.digest,null);assert.ok(refused.report.reasons.includes('coverage_not_complete'));
 assert.ok(!fs.existsSync(refused.prefix+'.manifest.json'),'no import-shaped file for a run that is not a candidate');
 assert.ok(fs.existsSync(refused.prefix+'.capture.json'));
 if(fs.existsSync(refused.prefix+'.diagnostic-plan.json')){
  const diagnostic=JSON.parse(fs.readFileSync(refused.prefix+'.diagnostic-plan.json','utf8'));
  assert.equal(diagnostic.kind,'family_b_diagnostic_plan_not_importable');assert.equal(diagnostic.digest,undefined);assert.equal(mode(refused.prefix+'.diagnostic-plan.json'),0o600);
 }
 // A listing that moves while the run reads: no candidate and no digest, even with valid D1 records.
 const moved=database();seed(moved);const objects={[KEY]:{etag:'e1',body:JSON.stringify(record())}};
 const shifting=await exec({file:moved,objects,r2:(target,method,counts)=>{if(target.searchParams.get('list-type')==='2'&&counts.list===1)objects[R2_ACTION_PREFIX+'late.json']={etag:'e9',body:JSON.stringify(record('late'))};return null;}},ENV,['--accept-r2-residual']);
 assert.equal(shifting.report.decision,'no_import');assert.equal(shifting.report.digest,null);assert.ok(shifting.report.reasons.includes('r2_listing_moved'));assert.ok(!fs.existsSync(shifting.prefix+'.manifest.json'));
 // A write failure stops the run: nothing is logged and the artifact is never written after a failed capture.
 const failing=world({file:database()});const written=[];const logged=[];
 await assert.rejects(()=>run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:failing.fetchImpl,log:text=>logged.push(text),write:file=>{written.push(file);throw new ControlledError('private_output_unavailable');}}),error=>error.code==='private_output_unavailable');
 assert.equal(written.length,1,'the capture is first, and nothing follows its failure');assert.equal(logged.length,0);
}

// ---- 5. strict D1 reads, through the real wrapper ----
{
 const emptyResults=()=>new Response(JSON.stringify({success:true,result:[{success:true,meta:{rows_read:0,rows_written:0,changed_db:false}}]}),{status:200});
 const noRows=()=>new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:0,changed_db:false}}]}),{status:200});
 const envelope=result=>new Response(JSON.stringify({success:true,result}),{status:200});
 const failure=async(d1,pattern)=>{const w=world({file:database(),d1});await assert.rejects(()=>run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:w.fetchImpl,log:()=>{}}),pattern);};
 await failure(sql=>/FROM discovery_decision_history/.test(sql)?emptyResults():null,/no result rows array/);
 await failure(sql=>/FROM discovery_intent/.test(sql)?emptyResults():null,/no result rows array/);
 await failure(sql=>/COUNT\(\*\) AS n FROM discovery_observation\b/.test(sql)&&!/confirmed/.test(sql)?noRows():null,/count_unreadable/);
 // A malformed marker row makes the acquisition not coherent: no candidate.
 const w=world({file:database(),d1:sql=>/FROM discovery_authority/.test(sql)?new Response(JSON.stringify({success:true,result:[{success:true,results:[{mode:null,cutover:'open',generation:5}],meta:{rows_read:1,rows_written:0,changed_db:false}}]}),{status:200}):null});
 const report=await run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:w.fetchImpl,log:()=>{}});
 assert.equal(report.decision,'no_import');assert.equal(report.coverage.acquisition.d1.reason,'authority_unreadable');
 // The single-statement envelope is strict: a statement result without `success: true`, or two statement results, is a failed read, never an empty history.
 await failure(sql=>/FROM discovery_decision_history/.test(sql)?envelope([{results:[]}]):null,/not exactly one successful statement/);
 await failure(sql=>/FROM discovery_decision_history/.test(sql)?envelope([{success:true,results:[]},{success:true,results:[]}]):null,/not exactly one successful statement/);
 // A marker that is not exactly one row with integer generation, string mode and cutover is not coherent: no candidate (and a COUNT that is not an integer is a failed read).
 const markerFrom=rows=>sql=>/FROM discovery_authority/.test(sql)?rows:null;
 for(const [name,rows] of [['two rows',[{mode:'d1',cutover:'open',generation:5},{mode:'d1',cutover:'open',generation:5}]],['false',[{mode:'d1',cutover:'open',generation:false}]],['blank',[{mode:'d1',cutover:'open',generation:' '}]],['string',[{mode:'d1',cutover:'open',generation:'5'}]],['no row',[]]]){
  const w2=world({file:database(),d1:markerFrom(rows)});
  const r=await run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:w2.fetchImpl,log:()=>{}});
  assert.equal(r.decision,'no_import',name);assert.equal(r.coverage.acquisition.d1.reason,'authority_unreadable',name);assert.equal(r.digest,null,name);
 }
 await failure(sql=>/COUNT\(\*\) AS n FROM discovery_observation\b/.test(sql)&&!/confirmed/.test(sql)?[{n:'3'}]:null,/count_unreadable/);
 await failure(sql=>/COUNT\(\*\) AS n FROM discovery_observation\b/.test(sql)&&!/confirmed/.test(sql)?[{n:3},{n:4}]:null,/count_unreadable/);
 // Real-REST page order: a later FULL page that moves backwards, a duplicate or invalid short terminal page (history is read in pages of 500).
 {
  const big=database();
  ok(big,"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<600) INSERT INTO discovery_decision_history (observation_key,revision,generation,written_at,writer,payload_json) SELECT 'film '||substr('00000'||i,-5)||'|2000',1,1,'2026-11-02T00:00:00.000Z','resolver_chunk','{}' FROM c");
  const okRun=await run({argv:argv('--out',outputs()),env:ENV,fetchImpl:world({file:big}).fetchImpl,log:()=>{}});
  assert.equal(okRun.coverage.sizes.historyRows,600,'a genuine multi-page read is complete');
  const backwards=world({file:big,d1:(sql,count,rows)=>/FROM discovery_decision_history/.test(sql)&&/\) > \(/.test(sql)?[...rows].reverse():null});
  await assert.rejects(()=>run({argv:argv('--out',outputs()),env:ENV,fetchImpl:backwards.fetchImpl,log:()=>{}}),/page_not_ordered/);
 }
 for(const [name,mutate,pattern] of [['duplicate terminal',rows=>[...rows,rows[0]],/page_not_ordered/],['earlier key',rows=>rows.length>1?[rows[1],rows[0]]:[{...rows[0],observation_key:'a'},rows[0]],/page_not_ordered/],['null key',rows=>[{...rows[0],observation_key:null}],/page_key_invalid/],['string revision',rows=>[{...rows[0],revision:'1'}],/page_key_invalid/]]){
  const w3=world({file:(()=>{const f=database();seed(f);history(f,'film other|2000','resolver_chunk',{status:'unresolved'});return f;})(),d1:(sql,count,rows)=>/FROM discovery_decision_history/.test(sql)&&rows.length?mutate(rows):null});
  await assert.rejects(()=>run({argv:argv('--out',outputs()),env:ENV,fetchImpl:w3.fetchImpl,log:()=>{}}),pattern,name);
 }
 await assert.rejects(()=>readFamilyBSources({prepare:()=>({bind:()=>({all:async()=>({results:[{},{},{}]})})})},{pageSize:2}),/page_over_limit/);
 // A valid empty page is valid (an empty database).
 const valid=await exec({file:database()},ENV,['--accept-r2-residual']);assert.ok(valid.report.coverage.acquisition.d1.established);
 // A later page without a result array, and a page that does not advance, stop the read.
 const rowsOf=count=>Array.from({length:count},(_,i)=>({observation_key:'k'+i,revision:1,generation:1,written_at:null,writer:'resolver_chunk',payload_json:'{}'}));
 let call=0;
 await assert.rejects(()=>readFamilyBSources({prepare:()=>({bind:()=>({all:async()=>{call++;return call===1?{results:rowsOf(2)}:{};}})})},{pageSize:2}),/read_malformed/);
 await assert.rejects(()=>readFamilyBSources({prepare:()=>({bind:()=>({all:async()=>({results:rowsOf(2)})})})},{pageSize:2}),/page_not_ordered/);
 // The strict binding refuses a response without a result array.
 await assert.rejects(()=>strictBinding({allStrict:async()=>{throw new Error('no rows');}}).prepare('SELECT 1').bind().all(),/no rows/);
}

// ---- 6. the R2 target is pinned before the first request, and nothing retries ----
{
 const stop=async(env,code)=>{let calls=0;await assert.rejects(()=>run({argv:argv('--out',outputs()),env,fetchImpl:async()=>{calls++;throw new Error('network');},log:()=>{}}),error=>error.code===code);assert.equal(calls,0,'no request before both targets validate ('+code+')');};
 await stop({...ENV,R2_SNAPSHOT_ACCOUNT_ID:'a'.repeat(32)},'r2_target_identity_mismatch');
 await stop({...ENV,R2_SNAPSHOT_BUCKET:'other-bucket'},'r2_target_identity_mismatch');
 await stop({...ENV,R2_SNAPSHOT_ENDPOINT:'https://example.invalid'},'r2_endpoint_refused');
 await stop({...ENV,R2_SNAPSHOT_ENDPOINT:PRODUCTION_R2_ENDPOINT},'r2_endpoint_refused');
 await stop({D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'t'},'r2_credentials_missing');
 assert.equal(r2Credentials(ENV).bucket,'iptv');
 // 503 and a network failure on a GET: exactly one request, the run stops.
 for(const [name,r2] of [['503',(target,method)=>method==='GET'&&target.pathname.split('/').filter(Boolean).length>=2?new Response('',{status:503}):null],['network',(target,method)=>{if(method==='GET'&&target.pathname.split('/').filter(Boolean).length>=2)throw new Error('reset');return null;}]]){
  const w=world({file:database(),r2});let gets=0;const inner=w.fetchImpl;
  await assert.rejects(()=>run({argv:argv('--out',outputs()),env:ENV,fetchImpl:async(url,init)=>{if(new URL(url).pathname.split('/').filter(Boolean).length>=2&&new URL(url).hostname.endsWith('r2.cloudflarestorage.com'))gets++;return inner(url,init);},log:()=>{}}),Error,name);
  assert.equal(gets,1,name+': one GET, no retry');
 }
 // A 503 on the first listing: one request, no retry.
 let lists=0;const wl=world({file:database(),r2:(target)=>{if(target.searchParams.get('list-type')==='2'){lists++;return new Response('',{status:503});}return null;}});
 await assert.rejects(()=>run({argv:argv('--out',outputs()),env:ENV,fetchImpl:wl.fetchImpl,log:()=>{}}),error=>error.kind==="source_http");assert.equal(lists,1);
}

// ---- 7. paging attacks on the real listing path ----
{
 const listing=async(r2,objects)=>{const w=world({file:database(),objects,r2});return run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:w.fetchImpl,log:()=>{}});};
 const two={[KEY]:{etag:'e1',body:JSON.stringify(record())},[R2_ACTION_PREFIX+'b.json']:{etag:'e2',body:'{}'}};
 // A repeated continuation token.
 await assert.rejects(()=>listing((target,method,counts)=>{if(target.searchParams.get('list-type')==='2')return new Response('<ListBucketResult><IsTruncated>true</IsTruncated><KeyCount>1</KeyCount><NextContinuationToken>same</NextContinuationToken><Contents><Key>'+R2_ACTION_PREFIX+'a'+counts.list+'.json</Key><Size>1</Size><ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>',{status:200});return null;},two),error=>/cursor/i.test(error.message)||error.kind==='listing');
 // A truncated Contents element, a KeyCount that disagrees with the entries, a page without IsTruncated.
 const page=inner=>(target)=>target.searchParams.get('list-type')==='2'?new Response('<ListBucketResult><IsTruncated>false</IsTruncated>'+inner+'</ListBucketResult>',{status:200}):null;
 await assert.rejects(()=>listing(page('<KeyCount>1</KeyCount><Contents><Key>'+KEY+'</Key><Size>1</Size><ETag>&quot;x&quot;</ETag>'),two),error=>error.kind==='protocol');
 await assert.rejects(()=>listing(page('<KeyCount>3</KeyCount><Contents><Key>'+KEY+'</Key><Size>1</Size><ETag>&quot;x&quot;</ETag></Contents>'),two),error=>error.kind==='protocol');
 await assert.rejects(()=>listing((target)=>target.searchParams.get('list-type')==='2'?new Response('<ListBucketResult></ListBucketResult>',{status:200}):null,two),error=>error.kind==='protocol');
 // A key outside the scoped prefix is refused.
 await assert.rejects(()=>listing(page('<KeyCount>1</KeyCount><Contents><Key>other/x.json</Key><Size>1</Size><ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>'),two),error=>error.code==='r2_listing_outside_prefix');
 // Malformed S3 listings are never an empty complete one (strict mode): root not closed / KeyCount missing, a self-closing or nested or truncated entry, an absent Size, a non-adjacent token recurrence.
 const wrap=(inner,close='</ListBucketResult>')=>'<ListBucketResult>'+inner+close;
 const entry=(key,extra='<Size>1</Size>')=>'<Contents><Key>'+R2_ACTION_PREFIX+key+'</Key>'+extra+'<ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>';
 const bodies=[
  ['root not closed',wrap('<IsTruncated>false</IsTruncated>','')],['no KeyCount',wrap('<IsTruncated>false</IsTruncated>')],['no closing root, with KeyCount','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>'],
  ['self-closing entry',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents/>')],['nested entry',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Contents><Key>'+R2_ACTION_PREFIX+'a</Key></Contents></Contents>')],
  ['absent Size',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount>'+entry('a','')) ],['comment hides the elements','<ListBucketResult><!--<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>--></ListBucketResult>'],
  ['mismatched tag','<ListBucketResult><Unknown><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['unknown element','<ListBucketResult><Unknown>x</Unknown><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['CDATA','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><Name><![CDATA[x]]></Name></ListBucketResult>'],
  ['doctype','<!DOCTYPE x><ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['text outside the root','junk<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['two roots','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult><ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['wrong closing tag','<ListBucketResult><IsTruncated>false</KeyCount><KeyCount>0</KeyCount></ListBucketResult>'],
  ['bare ampersand','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><Name>a & b</Name></ListBucketResult>'],
  ['entry with an unknown child',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Key>'+R2_ACTION_PREFIX+'a</Key><Size>1</Size><ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified><Evil>1</Evil></Contents>')],
  ['mixed text at the start of the root','<ListBucketResult>unexpected text<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['mixed text between root children','<ListBucketResult><IsTruncated>false</IsTruncated>unexpected text<KeyCount>0</KeyCount></ListBucketResult>'],
  ['mixed text at the end of the root','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>unexpected text</ListBucketResult>'],
  ['mixed text before the first child of Contents',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents>text<Key>'+R2_ACTION_PREFIX+'a</Key><Size>1</Size><ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>')],
  ['mixed text in Owner',wrap('<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Key>'+R2_ACTION_PREFIX+'a</Key><Size>1</Size><ETag>&quot;x&quot;</ETag><LastModified>2026-11-01T00:00:00.000Z</LastModified><Owner>text<ID>1</ID></Owner></Contents>')],
  ['empty token element on a final page','<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><NextContinuationToken/></ListBucketResult>'],
  ['empty token on a truncated page','<ListBucketResult><IsTruncated>true</IsTruncated><KeyCount>0</KeyCount><NextContinuationToken></NextContinuationToken></ListBucketResult>'],
  ['empty listing of another prefix','<ListBucketResult><Name>iptv</Name><Prefix>other/prefix/</Prefix><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['empty listing of another bucket','<ListBucketResult><Name>other-bucket</Name><Prefix>'+R2_ACTION_PREFIX+'</Prefix><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['echoed cursor that was not requested','<ListBucketResult><ContinuationToken>not-requested</ContinuationToken><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>'],
  ['two IsTruncated',wrap('<IsTruncated>false</IsTruncated><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>')],
  ['token on a final page',wrap('<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><NextContinuationToken>t</NextContinuationToken>')],['truncated without token',wrap('<IsTruncated>true</IsTruncated><KeyCount>0</KeyCount>')],
 ];
 assert.equal(bodies.length,29,'the whole table of malformed listings is present');
 for(const name of ['comment hides the elements','mismatched tag','mixed text at the start of the root','mixed text before the first child of Contents','empty token element on a final page','empty listing of another prefix'])assert.ok(bodies.some(([label])=>label===name),name);
 for(const [name,body] of bodies){
  // Through the production run, with eligible D1 history: the malformed listing is refused and NO artifact (not even a capture) is produced.
  const f=database();seed(f);const prefix=outputs();
  const w5=world({file:f,objects:two,r2:target=>target.searchParams.get('list-type')==='2'?new Response(body,{status:200}):null});
  await assert.rejects(()=>run({argv:argv('--out',prefix,'--accept-r2-residual'),env:ENV,fetchImpl:w5.fetchImpl,log:()=>{}}),error=>error.kind==='protocol',name);
  assert.ok(!['.capture.json','.manifest.json','.diagnostic-plan.json'].some(suffix=>fs.existsSync(prefix+suffix)),name+': no artifact');
 }
 // A non-adjacent repeated token (a, b, a) is a loop.
 {
  const tokens=['t1','t2','t1'];let page=0;
  await assert.rejects(()=>listing((target)=>{if(target.searchParams.get('list-type')!=='2')return null;const token=tokens[page];page++;return new Response(wrap('<IsTruncated>true</IsTruncated><KeyCount>1</KeyCount><NextContinuationToken>'+token+'</NextContinuationToken>'+entry('p'+page)),{status:200});},two),error=>error.code==='r2_listing_cursor_repeated');
  assert.equal(page,3,'the visited cursor is refused BEFORE the request that would repeat it is issued');
 }
 // The valid empty listing is accepted through `run` (and still yields no artifact without residual acceptance of anything to import).
 {
  const real='<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>iptv</Name><Prefix>'+R2_ACTION_PREFIX+'</Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>';
  const w4=world({file:(()=>{const f=database();seed(f);return f;})(),objects:{},r2:target=>target.searchParams.get('list-type')==='2'?new Response(real,{status:200}):null});
  const r=await run({argv:argv('--out',outputs(),'--accept-r2-residual'),env:ENV,fetchImpl:w4.fetchImpl,log:()=>{}});
  assert.equal(r.coverage.acquisition.r2.established,true);
 }
 // Multi-page listing is read whole.
 const many=Object.fromEntries(Array.from({length:5},(_,i)=>[R2_ACTION_PREFIX+'k'+i+'.json',{etag:'e'+i,body:'{}'}]));
 const w=world({file:database(),objects:many,pageSize:2});
 const source=r2Source({calls:{},list:async(cursor,prefix)=>{const r=await w.fetchImpl('https://'+PRODUCTION_ACCOUNT_ID+'.r2.cloudflarestorage.com/iptv?list-type=2&prefix='+encodeURIComponent(prefix)+(cursor?'&continuation-token='+cursor:''));return (await import('../scripts/r2-snapshot-export.mjs')).parseListing(await r.text());},get:async()=>null});
 assert.equal((await source.list()).length,5);
}

// ---- 7b. a partial private write leaves no incomplete file ----
{
 const {writePrivate}=await import('../scripts/letterboxd-claim-cohort-preflight-production.mjs');
 const destination=path.join(root,'partial.json');const original=fs.writeSync;
 fs.writeSync=()=>{throw new Error('disk full');};
 try{assert.throws(()=>writePrivate(destination,'{"a":1}'),error=>error.code==='private_output_unavailable');}finally{fs.writeSync=original;}
 assert.ok(!fs.existsSync(destination),'the exclusively created, incomplete file is removed');
 writePrivate(destination,'x'.repeat(100000));assert.equal(fs.statSync(destination).size,100000);
}

// ---- 8. the report is closed over arbitrary source text ----
{
 const file=database();seed(file);
 history(file,'film sentinel-a|2001','sentinel-writer-text',{status:'sentinel-status-text',identitySource:'tmdb_detail',tmdbId:9});
 history(file,'film sentinel-b|2002','resolver_chunk',{status:'sentinel-status-two'});
 ok(file,"INSERT INTO discovery_decision (observation_key,programme_run_id,generation,status,attempts,evidence_key,terminal_reason,retry_at,tmdb_id,media_kind,film_id,decision_hash,payload_json) VALUES ('film sentinel-b|2002',NULL,1,'x',0,NULL,NULL,NULL,NULL,NULL,NULL,'"+'0'.repeat(64)+"','{\"status\":\"sentinel-status-two\"}')");
 const result=await exec({file},ENV,['--accept-r2-residual']);
 const text=JSON.stringify(result.report);
 assert.ok(!text.includes('sentinel'),'no unknown source text in the public report: '+text.match(/.{20}sentinel.{20}/)?.[0]);
 assert.ok('unknown_writer' in result.report.coverage.unknownWriters||Object.keys(result.report.coverage.counts.b6.historyByWriterAndStatus).some(key=>key.startsWith('unknown_writer')));
 const capture=fs.readFileSync(result.prefix+'.capture.json','utf8');
 assert.ok(capture.includes('sentinel-writer-text')&&capture.includes('sentinel-status-text'),'the exact values stay in the private capture');
}
// ---- 9. the offline replay of a frozen capture ----
{
 // A capture from a live (fake) run with two identical history revisions: a REDUNDANT exclusion that no longer blocks, and an unknown status in the payload.
 const f=database();seed(f);history(f,'film other|1999','resolver_chunk',{status:'verified',identitySource:'tmdb_detail',tmdbId:100,checkedAt:'2026-11-01T00:00:00.000Z'},2);
 history(f,'film statuses|2003','import',{status:'no_confident_match',checkedAt:'2026-11-01T00:00:00.000Z'});
 const live=await exec({file:f},ENV,['--accept-r2-residual']);
 assert.equal(live.report.decision,'manifest_candidate','a pure-duplicate exclusion is covered: a candidate');
 assert.equal(live.report.plan.excluded,1);assert.equal(live.report.plan.redundantExcluded,1);assert.equal(live.report.plan.blockingExcluded,0);
 assert.deepEqual(Object.keys(live.report.coverage.unknownWriters),[],'the historical import writer is a classified decision writer');
 assert.ok(Object.keys(live.report.coverage.counts.b6.historyByWriterAndStatus).includes('import|no_confident_match'),'the observed status is a closed label');
 const capturePath=live.prefix+'.capture.json';const before=fs.readFileSync(capturePath);
 // Replay offline: no environment, no fetch; the capture is read, never written; the result equals the live one.
 const out=outputs();const logged=[];
 const replayed=await run({argv:argv('--out',out,'--replay',capturePath,'--accept-r2-residual'),env:{},fetchImpl:async()=>{throw new Error('the replay must not use the network');},log:text=>logged.push(text)});
 assert.equal(replayed.mode,'replay');assert.equal(replayed.network,false);assert.equal(replayed.decision,'manifest_candidate');
 assert.equal(replayed.coverage.sizes.historyRows,live.report.coverage.sizes.historyRows);
 assert.ok(before.equals(fs.readFileSync(capturePath)),'the original capture is preserved byte for byte');
 const artifact=JSON.parse(fs.readFileSync(out+'.manifest.json','utf8'));assert.equal(artifact.digest,replayed.digest);assert.equal(mode(out+'.manifest.json'),0o600);
 assert.ok(!fs.existsSync(out+'.capture.json'),'a replay writes no capture');
 // A replay without the residual acceptance of an R2 record, or from a capture with a blocking exclusion, is no_import with no manifest file.
 const refusedOut=outputs();
 const tampered=JSON.parse(before.toString('utf8'));tampered.sources.acquisition={...tampered.sources.acquisition,coherent:false,reason:'generation_moved'};
 const tamperedPath=path.join(root,'tampered.capture.json');fs.writeFileSync(tamperedPath,JSON.stringify(tampered),{mode:0o600});
 const incoherent=await run({argv:argv('--out',refusedOut,'--replay',tamperedPath),env:{},fetchImpl:async()=>{throw new Error('network');},log:()=>{}});
 assert.equal(incoherent.decision,'no_import');assert.equal(incoherent.digest,null);assert.ok(!fs.existsSync(refusedOut+'.manifest.json'));
 // Unreadable or malformed captures, and a capture inside the repository, are refused.
 await assert.rejects(()=>run({argv:argv('--out',outputs(),'--replay',path.join(root,'missing.json')),env:{},log:()=>{}}),/not readable/);
 fs.writeFileSync(path.join(root,'bad.json'),'{"sources":{}}');
 await assert.rejects(()=>run({argv:argv('--out',outputs(),'--replay',path.join(root,'bad.json')),env:{},log:()=>{}}),error=>error.code==='capture_malformed');
 await assert.rejects(()=>run({argv:argv('--out',outputs(),'--replay','docs/README.md'),env:{},log:()=>{}}),/outside the repository/);
 assert.throws(()=>parseArgs(argv('--out','x','--replay')),/--replay/);
}
console.log('identity evidence family (b) dry-run operator tests passed');
