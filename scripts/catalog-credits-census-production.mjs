#!/usr/bin/env node
// AIR-817 (ADR 0244 D8b): the dormant SELECT-only paced production reader of the one credits-parity census
// (scripts/catalog-credits-census.mjs). Merging it authorizes nothing. A live census needs its own owner GO
// naming the three digests `--status` prints, the page size, the hard `--max-statements` cap, the UTF-8 field
// and response bounds, snapshot level `observed`, and the catch-up expectation. EPG credits retirement is a
// later, separate GO after the sanitized report is on AIR-897. There is no second sweep.
//
// This adapter is not a snapshot: the strongest verdict is `observed` (count-only membership, not proven).
// `consistent` is only the local replica CLI. An `observed` report is not automatically retirement-ready.
//
//   --status     (default) no database. Prints the pinned digests, bounds, snapshot level and catch-up expectation.
//   --estimate   --target iptv   bounded pre-read only (marker, catch-up, high water, cohort, statement budget).
//   --run        --target iptv --by <id> --go <HTTPS owner GO> --confirm census
//                --operator-sha256 <digest> --adapter-sha256 <digest> --statements-digest <digest>
//                --max-statements N --catchup-expectation closed --report-file NEW_FILE
//                [--page-size N]
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {
 assertReadOnly,CensusStop,CENSUS_VERSION,FIELD_BYTES,MAX_RESPONSE_BYTES,PAGE_SIZE,PAGE_SIZE_CAP,
 READ_STATEMENTS,operatorSha256 as censusOperatorSha256,runCensus,statementBudget,statementsDigest
} from './catalog-credits-census.mjs';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const PINNED_FILES=Object.freeze([
 'scripts/catalog-credits-census-production.mjs',
 'scripts/catalog-credits-census.mjs',
 'scripts/d1-adapter.mjs',
 'scripts/published-epg-production.mjs'
]);
export const ADAPTER_FILE='scripts/d1-adapter.mjs';
export const PACING_MIN_INTERVAL_MS=100;
export const SNAPSHOT_LEVEL='observed';
export const COMMANDS=['status','estimate','run'];
const HEX64=/^[0-9a-f]{64}$/;
const HTTPS=/^https:\/\/\S+$/;
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));
export const adapterSha256=()=>sha256(fs.readFileSync(path.join(ROOT,ADAPTER_FILE)));

const FORBIDDEN=/\b(insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|pragma|begin|commit|rollback|savepoint|release)\b/i;
export function readOnlyTransport(fetchImpl,stats={requests:0,rowsRead:0,rowsWritten:0}){
 return async(url,init={})=>{
  const method=String(init.method||'GET').toUpperCase();
  if(method==='POST'){
   let body=null;try{body=JSON.parse(init.body);}catch{body=null;}
   const text=String(body?.sql??'').replace(/'(?:[^']|'')*'/g,"''").replace(/;\s*$/,'');
   if(!body||body.batch!==undefined||!/^\s*(?:with\b[\s\S]*?\)\s*)?select\b/i.test(text)||/;/.test(text)||FORBIDDEN.test(text))throw new OperatorStop('write_or_unknown_statement_refused',3);
  }else if(method!=='GET')throw new OperatorStop('write_or_unknown_statement_refused',3);
  stats.requests++;
  const response=await fetchImpl(url,init);
  if(method==='POST'){
   const payload=await response.clone().json().catch(()=>null);
   for(const item of Array.isArray(payload?.result)?payload.result:[]){
    stats.rowsRead+=Number(item?.meta?.rows_read||0);stats.rowsWritten+=Number(item?.meta?.rows_written||0);
    if(item?.meta?.changed_db===true||Number(item?.meta?.rows_written||0)>0)throw new CensusStop('read_reported_writes',{});
   }
  }
  return response;
 };
}

export function pacedFetch(fetchImpl,{sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),minIntervalMs=PACING_MIN_INTERVAL_MS,now=()=>Date.now()}={}){
 let lastStart=0;
 let chain=Promise.resolve();
 const pace=()=>{
  const turn=chain.then(async()=>{
   const wait=Math.max(0,lastStart+minIntervalMs-now());
   if(wait>0)await sleep(wait);
   lastStart=now();
  });
  chain=turn.catch(()=>{});
  return turn;
 };
 return async(url,init)=>{await pace();return fetchImpl(url,init);};
}

export function productionCensusReader(adapter){
 return async(sql,params=[])=>{
  const inspected=await adapter.inspect(assertReadOnly(sql),params);
  if(inspected.rowsWritten!==0)throw new CensusStop('read_reported_writes',{});
  return {results:inspected.rows,meta:{rows_read:inspected.rowsRead,rows_written:inspected.rowsWritten}};
 };
}

export function envelope(){
 return {
  censusVersion:CENSUS_VERSION,
  operatorSha256:operatorSha256(),
  censusOperatorSha256:censusOperatorSha256(),
  adapterSha256:adapterSha256(),
  statementsDigest:statementsDigest(),
  files:fileDigests(),
  pageSize:PAGE_SIZE,pageSizeCap:PAGE_SIZE_CAP,
  fieldBytes:FIELD_BYTES,maxResponseBytes:MAX_RESPONSE_BYTES,
  pacing:{minIntervalMs:PACING_MIN_INTERVAL_MS},
  snapshot:{level:SNAPSHOT_LEVEL,atomic:false,coverageIdentity:'count_only_membership_not_proven'},
  catchupExpectation:'closed (closed_at set and last_residual 0). An open or residual catch-up is reported, never hidden; --run names the observed state.',
  claims:{liveParity:false,retirementReady:false},
  production:'dormant. Merging authorizes nothing. A production census needs an operation-specific owner GO naming operatorSha256, adapterSha256, statementsDigest, page size, --max-statements, fieldBytes, maxResponseBytes, snapshot level observed, and the catch-up expectation. This adapter cannot claim consistent. An observed report is not automatically sufficient for EPG credits retirement. The sanitized aggregate report goes to AIR-897 before any retirement. There is no second sweep.'
 };
}

export function parseArgs(argv){
 const out={mode:'status',target:null,by:null,go:null,confirm:null,operatorSha256:null,adapterSha256:null,statementsDigest:null,pageSize:PAGE_SIZE,maxStatements:null,catchupExpectation:null,reportFile:null};
 const take=(name)=>{const value=argv[++index];if(value==null||String(value).startsWith('--'))throw new OperatorStop('usage',2,{option:name});return value;};
 let index=0,commandSet=false;
 for(;index<argv.length;index++){
  const arg=argv[index];
  if(arg==='--status'||arg==='--estimate'||arg==='--run'){
   if(commandSet)throw new OperatorStop('usage',2,{option:'one command'});
   commandSet=true;
   out.mode=arg.slice(2);
  }
  else if(arg==='--target')out.target=take('--target');
  else if(arg==='--by')out.by=take('--by');
  else if(arg==='--go')out.go=take('--go');
  else if(arg==='--confirm')out.confirm=take('--confirm');
  else if(arg==='--operator-sha256')out.operatorSha256=take('--operator-sha256');
  else if(arg==='--adapter-sha256')out.adapterSha256=take('--adapter-sha256');
  else if(arg==='--statements-digest')out.statementsDigest=take('--statements-digest');
  else if(arg==='--page-size')out.pageSize=Number(take('--page-size'));
  else if(arg==='--max-statements')out.maxStatements=Number(take('--max-statements'));
  else if(arg==='--catchup-expectation')out.catchupExpectation=take('--catchup-expectation');
  else if(arg==='--report-file')out.reportFile=take('--report-file');
  else throw new OperatorStop('unknown_argument',2,{argument:arg});
 }
 if(!Number.isInteger(out.pageSize)||out.pageSize<1||out.pageSize>PAGE_SIZE_CAP)throw new CensusStop('page_size_out_of_range',{pageSize:out.pageSize});
 if(out.mode==='status'){
  if(out.target||out.by||out.go||out.confirm||out.operatorSha256||out.adapterSha256||out.statementsDigest||out.maxStatements||out.catchupExpectation||out.reportFile)throw new OperatorStop('usage',2,{option:'status is local'});
  return out;
 }
 if(out.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(out.mode==='estimate'){
  if(out.go||out.confirm||out.operatorSha256||out.adapterSha256||out.statementsDigest||out.catchupExpectation||out.reportFile||out.by)throw new OperatorStop('usage',2,{option:'estimate'});
  return out;
 }
 if(!out.by)throw new OperatorStop('usage',2,{option:'--by'});
 if(!HTTPS.test(String(out.go||'')))throw new OperatorStop('go_reference_required',2);
 if(out.confirm!=='census')throw new OperatorStop('confirm',2);
 for(const [name,value] of [['--operator-sha256',out.operatorSha256],['--adapter-sha256',out.adapterSha256],['--statements-digest',out.statementsDigest]]){
  if(!HEX64.test(String(value||'')))throw new OperatorStop('usage',2,{option:name});
 }
 if(!Number.isInteger(out.maxStatements)||out.maxStatements<1)throw new OperatorStop('max_statements_required',2);
 if(out.catchupExpectation!=='closed'&&out.catchupExpectation!=='absent'&&out.catchupExpectation!=='open')throw new OperatorStop('catchup_expectation_required',2);
 if(!out.reportFile)throw new OperatorStop('report_file_required',2);
 return out;
}

function catchupOf(rows){
 if(rows==null)return {state:'unknown',lastResidual:null};
 if(!rows.length)return {state:'absent',lastResidual:null};
 const row=rows[0];
 return {state:row.closed_at?'closed':'open',lastResidual:row.last_residual==null?null:Number(row.last_residual)};
}

function assertCatchup(observed,expectation){
 if(expectation==='closed'){
  if(observed.state!=='closed'||observed.lastResidual!==0)throw new CensusStop('catchup_expectation_mismatch',{observed,expectation});
  return;
 }
 if(observed.state!==expectation)throw new CensusStop('catchup_expectation_mismatch',{observed,expectation});
}

export async function connect({env=process.env,fetchImpl=globalThis.fetch,sleep,now,minIntervalMs=PACING_MIN_INTERVAL_MS}={}){
 const stats={requests:0,rowsRead:0,rowsWritten:0};
 const fetchGuarded=readOnlyTransport(pacedFetch(fetchImpl,{sleep,now,minIntervalMs}),stats);
 const adapter=createD1Adapter({target:productionTarget(env),databaseId:PRODUCTION_DATABASE_ID,fetchImpl:fetchGuarded,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
 return {adapter,stats,read:productionCensusReader(adapter)};
}

const rowsOf=async(read,sql,params=[])=>{const answer=await read(sql,params);return Array.isArray(answer)?answer:answer.results;};
async function estimateWith({read,pageSize}){
 const markerRows=await rowsOf(read,READ_STATEMENTS.marker);
 if(!markerRows?.[0]||markerRows[0].mode!=='d1'||markerRows[0].cutover!=='open')throw new CensusStop('authority_not_open',{mode:markerRows?.[0]?.mode,cutover:markerRows?.[0]?.cutover});
 const catchup=catchupOf(await rowsOf(read,READ_STATEMENTS.catchup));
 const pre=(await rowsOf(read,READ_STATEMENTS.pre))[0];
 if(!pre)throw new CensusStop('read_malformed',{kind:'pre'});
 const highWater=pre.high_water==null?'':String(pre.high_water);
 const cohortRow=(await rowsOf(read,READ_STATEMENTS.cohort,[highWater,highWater]))[0];
 if(!cohortRow)throw new CensusStop('read_malformed',{kind:'cohort'});
 const cohort=Number(cohortRow.cohort);
 return {cohort,beyond:Number(cohortRow.beyond),filmRedirects:Number(pre.film_redirects),pageSize,budget:statementBudget(cohort,pageSize),catchup,snapshotLevel:SNAPSHOT_LEVEL,coverageIdentity:'count_only_membership_not_proven'};
}

export async function main(argv=process.argv.slice(2),{env=process.env,fetchImpl=globalThis.fetch,write=text=>process.stdout.write(text),sleep,now,census=runCensus}={}){
 const args=parseArgs(argv);
 if(args.mode==='status'){write(JSON.stringify(envelope(),null,1)+'\n');return 0;}
 if(args.mode==='run'){
  if(args.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
  if(args.adapterSha256!==adapterSha256())throw new OperatorStop('adapter_digest_mismatch',3);
  if(args.statementsDigest!==statementsDigest())throw new OperatorStop('statements_digest_mismatch',3);
  if(fs.existsSync(args.reportFile))throw new CensusStop('report_file_exists');
 }
 const {read,stats}=await connect({env,fetchImpl,sleep,now});
 if(args.mode==='estimate'){
  write(JSON.stringify({...await estimateWith({read,pageSize:args.pageSize}),transport:stats},null,1)+'\n');
  return 0;
 }
 const pre=await estimateWith({read,pageSize:args.pageSize});
 assertCatchup(pre.catchup,args.catchupExpectation);
 const report=await census({read,pageSize:args.pageSize,maxStatements:args.maxStatements,snapshotLevel:SNAPSHOT_LEVEL});
 if(report.snapshot.level!==SNAPSHOT_LEVEL||report.snapshot.atomic===true||report.verdict==='consistent')throw new CensusStop('observed_reader_claimed_consistent',{});
 report.claims={...report.claims,liveParity:false,retirementReady:false};
 report.operator={by:args.by,go:args.go,operatorSha256:operatorSha256(),adapterSha256:adapterSha256(),statementsDigest:statementsDigest(),pacing:{minIntervalMs:PACING_MIN_INTERVAL_MS},transport:stats,catchupExpectation:args.catchupExpectation};
 const text=JSON.stringify(report,null,1)+'\n';
 if(/film:|person:/.test(text))throw new CensusStop('report_not_aggregate',{});
 fs.writeFileSync(args.reportFile,text,{flag:'wx',mode:0o600});
 write(text);
 return report.verdict==='observed'?0:2;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().then(code=>{process.exitCode=code;},error=>{
  const stop=error instanceof CensusStop||error instanceof OperatorStop;
  process.stderr.write((stop?'STOP '+(error.reason||error.message)+' '+JSON.stringify(error.details||{}):String(error.stack||error))+'\n');
  process.exitCode=error instanceof OperatorStop?error.exit:3;
 });
}
