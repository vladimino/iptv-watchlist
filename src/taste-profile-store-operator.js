// AIR-1192: the owner-only switch of the taste-profile authority from `prediction_profile` + R2 bodies to the D1 record tables of migration 0064 (MCP tool taste_profile_store_operator).
// A deploy changes no authority. `status` and `dry_run` only read; `apply` and `rollback` are one fenced D1 batch each, behind confirmGo and the pins `dry_run`/`status` returned.
// `apply` is the only reader of the historical R2 bodies: it imports each version of `prediction_profile` once. No R2 object is written or deleted.
import {sha256Hex} from './sha256-sync.js';
import {chunkText,readStoreHeader,readStoreProfile,storeAbsent} from './prediction-profile-store.js';
import {canonicalContentHash,commitProfileStore,readPredictionAuthority} from './prediction-d1.js';

const encoder=new TextEncoder();
const LEGACY_SQL='SELECT version,profile_hash,created_at,r2_key,content_sha256,lineage_json,active FROM prediction_profile ORDER BY version';
const RECORDS_SQL='SELECT version,profile_hash,origin,content_sha256,total_bytes,chunk_count,lineage_json,active FROM prediction_profile_record ORDER BY version';
const CHUNKS_SQL='SELECT version,ordinal,chunk_text FROM prediction_profile_chunk ORDER BY version,ordinal';
const answer=(body,status=200)=>({status,body});
const refuse=(refusal,extra={})=>answer({error:refusal,refusal,...extra},409);
const many=async(db,sql)=>(await db.prepare(sql).all()).results||[];
const parse=text=>{try{return text==null?null:JSON.parse(text);}catch{return undefined;}};
const sameJson=async(left,right)=>left===undefined||right===undefined?false:await canonicalContentHash(left)===await canonicalContentHash(right);

async function legacyBody(env,row){
 const object=await env.BUCKET.get(row.r2_key);
 if(!object)return {problem:'r2_body_missing'};
 let body;try{body=await object.json();}catch{return {problem:'r2_body_unreadable'};}
 if(await canonicalContentHash(body)!==row.content_sha256||body.version!==row.version||body.profileHash!==row.profile_hash||await canonicalContentHash(body.profile)!==row.profile_hash)return {problem:'r2_body_mismatch'};
 return {body};
}

// The whole import decision, read only. A problem of the ACTIVE version blocks the switch; a problem of an older version is reported and that version stays in R2 and in `prediction_profile` only.
async function plan(env,db){
 const [legacy,records,chunks]=await Promise.all([many(db,LEGACY_SQL),many(db,RECORDS_SQL),many(db,CHUNKS_SQL)]);
 const active=legacy.find(row=>row.active===1)??null,byVersion=new Map(records.map(row=>[row.version,row]));
 const imports=[],present=[],problems=[],historyProblems=[];
 let currentEventExpected=null;
 for(const row of legacy){
  const record=byVersion.get(row.version),note=problem=>(row.active===1?problems:historyProblems).push({version:row.version,problem});
  if(record){
   const body=chunks.filter(chunk=>chunk.version===row.version).map(chunk=>chunk.chunk_text).join('');
   const profile=parse(body);
   if(record.profile_hash!==row.profile_hash||sha256Hex(body)!==record.content_sha256||encoder.encode(body).length!==record.total_bytes||profile===undefined||await canonicalContentHash(profile)!==row.profile_hash)note('record_body_mismatch');
   else if(row.active===1&&!await sameJson(parse(record.lineage_json),parse(row.lineage_json)))note('record_lineage_mismatch');
   else present.push(row.version);
  }
  if(record&&row.active!==1)continue;
  const read=await legacyBody(env,row);
  if(row.active===1)currentEventExpected=read.body?read.body.tasteProfileEventExpected===true:null;
  if(read.problem){note(read.problem);continue;}
  // the switched store derives `changeImpact` from the newest lineage link: it must be what the body states
  if(row.active===1){const lineage=parse(row.lineage_json),last=Array.isArray(lineage)?lineage.at(-1):null;
   if(!await sameJson(last?.version===row.version&&last?.profileHash===row.profile_hash?last.changeImpact??null:null,read.body.changeImpact??null)){note('change_impact_mismatch');continue;}}
  if(!record)imports.push({row,profile:read.body.profile});
 }
 if(!active)problems.push({version:null,problem:'no_active_profile'});
 return {active,imports,present,problems,historyProblems,currentEventExpected};
}

async function statusOf(env,db,authority){
 const header=await readStoreHeader(db);
 const legacy=await db.prepare('SELECT version,profile_hash,lineage_json FROM prediction_profile WHERE active=1').first();
 let store=null;
 if(header){
  let integrity='ok';
  try{const current=await readStoreProfile(db);if(await canonicalContentHash(current.profile)!==current.profileHash)integrity='profile_hash_mismatch';}catch(error){integrity=error.code||'unreadable';}
  store={version:header.version,profileHash:header.profile_hash,integrity};
 }
 return {switched:!!header,expect:header?{expectedProfileGeneration:authority.profileGeneration,expectedVersion:header.version,expectedProfileHash:header.profile_hash}:null,authority:{mode:authority.mode,generation:authority.generation,profileGeneration:authority.profileGeneration},store,
  legacy:legacy?{version:legacy.version,profileHash:legacy.profile_hash}:null,
  parity:header&&legacy?header.version===legacy.version&&header.profile_hash===legacy.profile_hash&&await sameJson(parse(header.lineage_json),parse(legacy.lineage_json)):null};
}

export async function tasteProfileStoreOperator(env,args){
 const mode=args.mode??'status';
 if(!['status','dry_run','apply','rollback'].includes(mode))return answer({error:'Invalid mode'},400);
 const db=env.DB,authority=await readPredictionAuthority(db,env);
 if(authority.mode!=='d1')return refuse('prediction_domain_not_d1');
 try{await db.prepare('SELECT 1 FROM prediction_profile_record LIMIT 1').first();}catch(error){if(storeAbsent(error))return refuse('profile_record_schema_absent');throw error;}
 if(mode==='status')return answer({mode,...await statusOf(env,db,authority)});
 const header=await readStoreHeader(db);
 if(mode==='dry_run'){
  const state=await statusOf(env,db,authority);
  if(header)return answer({mode,outcome:'already_switched',...state});
  const planned=await plan(env,db);
  return answer({mode,outcome:planned.problems.length?'blocked':'ready',...state,
   toImport:planned.imports.map(item=>item.row.version),alreadyRecorded:planned.present,problems:planned.problems,historyProblems:planned.historyProblems,currentEventExpected:planned.currentEventExpected,
   expect:planned.active?{expectedProfileGeneration:authority.profileGeneration,expectedVersion:planned.active.version,expectedProfileHash:planned.active.profile_hash}:null});
 }
 if(args.confirmGo!==true)return refuse('confirm_go_required');
 if(!Number.isInteger(args.expectedProfileGeneration)||!Number.isInteger(args.expectedVersion)||typeof args.expectedProfileHash!=='string')return answer({error:'expectedProfileGeneration, expectedVersion and expectedProfileHash are required'},400);
 const pinned=version=>authority.profileGeneration===args.expectedProfileGeneration&&version?.version===args.expectedVersion&&version?.profile_hash===args.expectedProfileHash;
 if(mode==='rollback'){
  if(!header)return answer({mode,outcome:'not_switched',...await statusOf(env,db,authority)});
  if(!pinned(header))return refuse('pins_moved',await statusOf(env,db,authority));
  const state=await statusOf(env,db,authority);
  // a version published on the switched store exists nowhere else: going back would lose it
  if(!state.parity)return refuse('published_after_switch',state);
  await commitProfileStore(env,authority,'taste-profile-store:rollback',[['UPDATE prediction_profile_record SET active=0 WHERE active=1',[]]]);
  return answer({mode,outcome:'rolled_back',...await statusOf(env,db,await readPredictionAuthority(db,env))});
 }
 if(header)return answer({mode,outcome:'already_switched',...await statusOf(env,db,authority)});
 const planned=await plan(env,db);
 if(planned.problems.length)return refuse('blocked',{problems:planned.problems});
 if(!pinned(planned.active))return refuse('pins_moved',await statusOf(env,db,authority));
 const statements=[];
 for(const {row,profile} of planned.imports){
  const body=JSON.stringify(profile),chunks=chunkText(body),current=row.active===1,lineage=row.lineage_json==null?null:JSON.stringify(JSON.parse(row.lineage_json));
  // the current version keeps the header shape the runner already writes (origin d1), so a rollback leaves a record the runner replays
  statements.push(['INSERT INTO prediction_profile_record (version,profile_hash,origin,legacy_r2_key,content_sha256,total_bytes,chunk_count,lineage_json,active,created_at) VALUES (?,?,?,?,?,?,?,?,0,?)',
   [row.version,row.profile_hash,current?'d1':'legacy_import',current?null:row.r2_key,sha256Hex(body),encoder.encode(body).length,chunks.length,lineage,new Date(row.created_at).toISOString()]],
   ...chunks.map((chunk,ordinal)=>['INSERT INTO prediction_profile_chunk (version,ordinal,chunk_text) VALUES (?,?,?)',[row.version,ordinal,chunk]]));
 }
 statements.push(['UPDATE prediction_profile_record SET active=1 WHERE version=?',[planned.active.version]]);
 await commitProfileStore(env,authority,'taste-profile-store:apply',statements);
 return answer({mode,outcome:'switched',imported:planned.imports.map(item=>item.row.version),historyProblems:planned.historyProblems,...await statusOf(env,db,await readPredictionAuthority(db,env))});
}
