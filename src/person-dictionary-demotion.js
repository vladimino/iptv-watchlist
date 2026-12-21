// AIR-767 / ADR 0236 O5: the OPERATOR contract that demotes stored dictionary-derived Person names to the
// historical display bridge and re-arms dictionary-only Persons. DORMANT: nothing in the Worker imports it and a
// deploy never runs it. It is executed by the owner's production operation under an exact owner GO; it is not
// reachable from any route, flag, MCP tool, Workflow, cron tick or Scheduled Task.
//   - FAIL CLOSED: `demotionPreflight` is read-only. It refuses on an incomplete schema, a Film/Person authority
//     that is not `open`, a Canonical Person authority that is not `canonical`, a person scope that is not enabled,
//     or a malformed GO / time / allowlist. Owner, identity, external `person_localization_source`, `person_record`,
//     redirects and the merge ledger are never rewritten.
//   - DRY RUN proposes `[{id, dimension, rowDigest}]` and its digest. APPLY takes that exact allowlist and
//     `go: {reference, allowlistDigest}`. A GO for another allowlist is `demote_go_mismatch` and nothing is written.
//     A listed row whose stored bytes moved is `moved`, never retried blind.
//   - DEMOTE, DO NOT DELETE. Eligible `person_dimension` localization rows (`authority`/`source` `dictionary`, not
//     owner) become `provisional` / `source: dictionary` / no reviewed privilege, with provenance `demotedFrom:
//     dictionary`. The value stays. A name alias is inserted if missing. Dictionary alias provenance is rewritten
//     to the same bridge marker; the alias row is kept. `people.json` is not touched.
//   - RE-ARM. `person_changed` with cause `dictionary_demotion` is emitted only when the Person has no Wikidata/TMDB
//     localization source after the write. Owner-sufficient Persons are not in the allowlist. An owner review is
//     never demoted and never re-armed.
//   - PROJECTION. `--retire-projection` inventories the O3 dual-write and refuses to drop it: `person` remains the
//     identity row for enrichment bootstrap and `PERSON_LIVE`; dropping `canonical-person-shadow.js` would drop
//     `person_record` writes, not the compatibility mirror. Permanent evidence, redirects and the ledger stay.
//   Merging this module authorizes nothing.
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {canonicalJson,digestOf} from './canonical-digest.js';
import {emitStatement} from './person-enrichment-store.js';
import {readControl} from './catalog-enrichment-store.js';
import {candidateOfFact,sufficient} from './domain/person-name-policy.js';

export const DEMOTE_CAUSE='dictionary_demotion';
export const PAGE_DEFAULT=50;
export const PAGE_MAX=200;
export const MIN_SCHEMA_VERSION=79;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GO_REFERENCE=/^https:\/\/[^\s]{8,300}$/;
const PERSON_ID=/^person:.+/;
const DIGEST=/^[0-9a-f]{64}$/;
const COLUMNS=['status','source','source_version','provenance_json','value','authority','last_error','failure_reason','retry_at','attempts','next_action','updated_at'];
const TABLES=['person','person_dimension','person_alias','person_localization_source','enrichment_signal','catalog_enrichment_scope','canonical_person_authority','film_person_authority','canonical_revision','person_record','person_redirect','person_merge'];
export const DICTIONARY_ROW_SQL=`dimension='localization' AND (authority='dictionary' OR source='dictionary' OR json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.authority')='dictionary') AND IFNULL(authority,'')<>'owner' AND IFNULL(json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.authority'),'')<>'owner'`;
const NOT_DEMOTED=`json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.demotedFrom') IS NOT 'dictionary'`;
const SELECT_ROW=`SELECT person_id,dimension,${COLUMNS.join(',')} FROM person_dimension WHERE person_id=? AND dimension='localization'`;
const absent=error=>/no such (table|column)/i.test(String(error?.cause?.message||error?.message||error));
const instant=value=>typeof value==='string'&&ISO.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString()===value;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const imageOf=row=>Object.fromEntries(COLUMNS.map(name=>[name,row[name]??null]));
const parseJson=value=>{try{return value?JSON.parse(value):null;}catch{return null;}};
const alreadyDemoted=row=>{
 if(!row||row.status!=='provisional'||row.source!=='dictionary'||(row.authority!=null&&row.authority!==''))return false;
 return parseJson(row.provenance_json)?.demotedFrom==='dictionary';
};
export function demotedProvenance(raw,at){
 const parsed=parseJson(raw);
 const base=plain(parsed)?{...parsed}:(raw==null||raw===''?{}:{raw});
 delete base.authority;
 return JSON.stringify({...base,authority:'bridge',demotedFrom:'dictionary',demotedAt:at});
}
export async function rowDigest(row){
 if(!row||typeof row.person_id!=='string')throw failed('film_person_invalid');
 return digestOf({id:row.person_id,dimension:row.dimension||'localization',...imageOf(row)});
}
export async function allowlistDigest(allowlist){
 return digestOf(checkAllowlist(allowlist));
}
export function checkAllowlist(allowlist){
 if(!Array.isArray(allowlist)||!allowlist.length)throw failed('film_person_invalid');
 const seen=new Set();
 const out=[];
 for(const item of allowlist){
  if(!plain(item)||item.dimension!=='localization'||!PERSON_ID.test(item.id||'')||!DIGEST.test(item.rowDigest||''))throw failed('film_person_invalid');
  const key=item.id+'\0'+item.dimension;
  if(seen.has(key))throw failed('film_person_invalid');
  seen.add(key);
  out.push({id:item.id,dimension:'localization',rowDigest:item.rowDigest});
 }
 return out.slice().sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}
export function timeProblems(at){
 const problems=[];
 if(!instant(at))problems.push('invalid_time');
 return problems;
}
function validInput({by,at,go}){
 const problems=timeProblems(at);
 if(!plain(go)||typeof go.reference!=='string'||!GO_REFERENCE.test(go.reference)||!DIGEST.test(go.allowlistDigest||''))problems.push('go_reference_missing');
 if(typeof by!=='string'||!by||by.length>120)problems.push('invalid_operator');
 return problems;
}
function pageSizeOf(limit){
 if(limit==null)return PAGE_DEFAULT;
 if(!Number.isInteger(limit)||limit<1||limit>PAGE_MAX)throw failed('film_person_invalid');
 return limit;
}

export function dictionaryEligible(row){
 if(!row||row.dimension!=='localization')return false;
 if(row.authority==='owner'||parseJson(row.provenance_json)?.authority==='owner')return false;
 if(alreadyDemoted(row))return false;
 return row.authority==='dictionary'||row.source==='dictionary'||parseJson(row.provenance_json)?.authority==='dictionary';
}
export function demotedFact(row){
 if(!row)return null;
 return {origin:'dimension',status:'provisional',source:'dictionary',authority:null,value:row.value,recordId:row.person_id,observedAt:row.updated_at,provenance:parseJson(row.provenance_json)};
}

const scopeView=row=>({scope:row.scope,activated:Number(row.activated),enabled:Number(row.enabled),cutoffAt:row.cutoff_at??null,bootstrapState:row.bootstrap_state,revision:Number(row.revision)});

export async function demotionPreflight(env,{now=new Date().toISOString()}={}){
 const handle=database(env);
 if(!handle)throw failed('film_person_unavailable');
 const problems=[],facts={};
 try{
  const version=(await one(handle,'SELECT version FROM schema_contract WHERE id=1'))?.version;
  facts.schemaVersion=version==null?null:Number(version);
  const present=new Set((await many(handle,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+TABLES.map(()=>'?').join(',')+")",TABLES)).map(row=>row.name));
  facts.missingTables=TABLES.filter(name=>!present.has(name));
  if(!(facts.schemaVersion>=MIN_SCHEMA_VERSION)||facts.missingTables.length){problems.push('schema_not_applied');return {ok:false,problems,facts};}
  try{
   const gate=await readAuthority(env);
   facts.filmPersonMarker={state:gate.state,generation:gate.generation};
   if(gate.open!==true||gate.state!=='open')problems.push('film_person_marker_not_open');
  }catch{facts.filmPersonMarker={state:'unreadable',generation:null};problems.push('film_person_marker_not_open');}
  try{
   const person=await one(handle,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
   facts.personAuthority=person?{mode:person.mode,generation:Number(person.generation)}:{mode:null,generation:null};
   if(!person||person.mode!=='canonical')problems.push('person_authority_not_canonical');
  }catch{facts.personAuthority={mode:'unreadable',generation:null};problems.push('person_authority_not_canonical');}
  try{
   const control=await readControl(env);
   facts.control={state:control.state,present:control.present,generation:control.generation,revision:control.revision};
   if(control.state!=='active')problems.push('control_not_active');
  }catch{facts.control={state:'unreadable'};problems.push('control_not_active');}
  const scopes=await many(handle,"SELECT scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at FROM catalog_enrichment_scope ORDER BY scope");
  facts.scopes=scopes.map(scopeView);
  const own=scopes.find(row=>row.scope==='person');
  if(!own||Number(own.activated)!==1||Number(own.enabled)!==1)problems.push('person_scope_not_enabled');
  else if(own.bootstrap_state!=='done')problems.push('person_bootstrap_not_done');
  const eligible=await one(handle,`SELECT COUNT(*) AS n FROM person_dimension WHERE ${DICTIONARY_ROW_SQL} AND ${NOT_DEMOTED}`);
  const demoted=await one(handle,"SELECT COUNT(*) AS n FROM person_dimension WHERE dimension='localization' AND json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.demotedFrom')='dictionary'");
  const owners=await one(handle,"SELECT COUNT(*) AS n FROM person_dimension WHERE dimension='localization' AND authority='owner'");
  const identity=await one(handle,"SELECT COUNT(*) AS n FROM person_dimension WHERE dimension='identity'");
  const aliases=await one(handle,"SELECT COUNT(*) AS n FROM person_alias WHERE json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.authority')='dictionary' OR json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.source')='dictionary'");
  const records=await one(handle,'SELECT COUNT(*) AS n FROM person_record');
  const redirects=await one(handle,'SELECT COUNT(*) AS n FROM person_redirect');
  const merges=await one(handle,'SELECT COUNT(*) AS n FROM person_merge');
  facts.counts={
   eligible:Number(eligible?.n||0),
   alreadyDemoted:Number(demoted?.n||0),
   ownerLocalization:Number(owners?.n||0),
   identityDimension:Number(identity?.n||0),
   dictionaryAliases:Number(aliases?.n||0),
   personRecord:Number(records?.n||0),
   redirects:Number(redirects?.n||0),
   merges:Number(merges?.n||0)
  };
  facts.compatibilityProjection={module:'src/canonical-person-shadow.js',dualWrite:true,authority:'canonical',dropOnThisOperator:false,reason:'person_table_still_identity_row'};
  facts.peopleJson={role:'frozen_provisional_cache',deleted:false};
  facts.at=now;
 }catch(error){
  if(absent(error)){problems.push('schema_not_applied');return {ok:false,problems,facts};}
  throw failed('film_person_unavailable',error);
 }
 return {ok:problems.length===0,problems,facts};
}

export async function dryRunDemotion(env,{limit,after=null}={}){
 const preflight=await demotionPreflight(env);
 const handle=database(env);
 const page=pageSizeOf(limit);
 if(after!=null&&(typeof after!=='string'||!PERSON_ID.test(after)))throw failed('film_person_invalid');
 const rows=await many(handle,`SELECT person_id,dimension,${COLUMNS.join(',')} FROM person_dimension WHERE ${DICTIONARY_ROW_SQL} AND ${NOT_DEMOTED} AND person_id>? ORDER BY person_id LIMIT ?`,[after||'',page]);
 const allowlist=[];
 for(const row of rows)allowlist.push({id:row.person_id,dimension:'localization',rowDigest:await rowDigest(row)});
 const digest=allowlist.length?await allowlistDigest(allowlist):null;
 return {writes:false,preflight,page:allowlist.length,complete:rows.length<page,cursor:rows.length?rows[rows.length-1].person_id:after,allowlist,allowlistDigest:digest};
}

function imageCondition(image){
 return {sql:'EXISTS (SELECT 1 FROM person_dimension WHERE person_id=? AND dimension=? AND '+COLUMNS.map(name=>name+' IS ?').join(' AND ')+')',params:(id,dimension)=>[id,dimension,...COLUMNS.map(name=>image[name]??null)]};
}

async function demoteOne(env,entry,{at,pin}){
 const handle=database(env);
 const row=await one(handle,SELECT_ROW,[entry.id]);
 if(!row)return {id:entry.id,state:'moved',reason:'row_absent'};
 if(alreadyDemoted(row))return {id:entry.id,state:'already',rearmed:false};
 if((await rowDigest(row))!==entry.rowDigest)return {id:entry.id,state:'moved',reason:'digest_mismatch'};
 if(!dictionaryEligible(row))return {id:entry.id,state:'moved',reason:'not_eligible'};
 const revision=Number((await one(handle,'SELECT revision FROM canonical_revision WHERE kind=? AND id=?',['person',entry.id]))?.revision??0);
 const provenance=demotedProvenance(row.provenance_json,at);
 const gate=fenced.bindProducerFence(env,assertWritable(await readAuthority(env)));
 if(gate.generation!==pin.filmPerson)throw failed('film_person_fence');
 const entities=[{kind:'person',id:entry.id,expected:revision}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode=? AND generation=?)'),['canonical',pin.person]]);
 statements.push([fenced.assertSql("EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person' AND activated=1 AND enabled=1 AND bootstrap_state='done')"),[]]);
 statements.push([fenced.assertSql("EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)"),[entry.id,entry.id]]);
 const image=imageCondition(imageOf(row));
 statements.push([fenced.assertSql(image.sql),image.params(entry.id,'localization')]);
 statements.push([fenced.assertSql("NOT EXISTS (SELECT 1 FROM person_dimension WHERE person_id=? AND dimension='localization' AND authority='owner')"),[entry.id]]);
 statements.push([`UPDATE person_dimension SET status='provisional',source='dictionary',source_version=CASE WHEN source_version IS NULL OR source_version='' THEN 'dictionary' ELSE source_version END,provenance_json=?,authority=NULL,next_action='keep',updated_at=? WHERE person_id=? AND dimension='localization'`,[provenance,at,entry.id]]);
 if(typeof row.value==='string'&&row.value)statements.push([`INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(person_id,kind,value) DO NOTHING`,[entry.id,'name',row.value,provenance]]);
 statements.push([`UPDATE person_alias SET provenance_json=json_set(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.authority',json('"bridge"'),'$.demotedFrom',json('"dictionary"'),'$.demotedAt',json_quote(?)) WHERE person_id=? AND (json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.authority')='dictionary' OR json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.source')='dictionary') AND json_extract(CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,'$.demotedFrom') IS NOT 'dictionary'`,[at,entry.id]]);
 const external=await one(handle,"SELECT 1 AS found FROM person_localization_source WHERE person_id=? AND source IN ('wikidata','tmdb')",[entry.id]);
 let rearm=false;
 if(!external){
  statements.push(emitStatement({kind:'person_changed',subject:entry.id,cause:DEMOTE_CAUSE,at}));
  rearm=true;
 }
 statements.push([fenced.BUMP,['person',entry.id,at]]);
 try{await fenced.commit(env,gate,statements,entities,[]);}
 catch(error){
  const code=error?.code||'unclassified';
  if(code==='film_person_revision_conflict'||code==='film_person_precondition'||code==='film_person_fence')return {id:entry.id,state:'moved',reason:code};
  throw error;
 }
 const after=await one(handle,SELECT_ROW,[entry.id]);
 if(!alreadyDemoted(after))return {id:entry.id,state:'uncertain',reason:'readback_not_demoted'};
 const bridge=candidateOfFact(demotedFact({...after,person_id:entry.id}));
 if(!bridge||bridge.source!=='bridge'||sufficient(bridge))return {id:entry.id,state:'uncertain',reason:'bridge_not_displayable'};
 return {id:entry.id,state:'written',rearmed:rearm};
}

export async function applyDemotion(env,{allowlist,go,by,at,after=null,maxPersons=PAGE_DEFAULT}={}){
 const problems=validInput({by,at,go});
 if(problems.length)return {outcome:'refused',problems,writes:false,written:[],already:[],moved:[],remaining:[],rearmed:[]};
 let list;
 try{list=checkAllowlist(allowlist);}catch{return {outcome:'refused',problems:['film_person_invalid'],writes:false,written:[],already:[],moved:[],remaining:[],rearmed:[]};}
 const digest=await allowlistDigest(list);
 if(digest!==go.allowlistDigest)return {outcome:'refused',problems:['demote_go_mismatch'],writes:false,written:[],already:[],moved:[],remaining:[],rearmed:[]};
 const preflight=await demotionPreflight(env,{now:at});
 if(!preflight.ok)return {outcome:'refused',problems:preflight.problems,writes:false,facts:preflight.facts,written:[],already:[],moved:[],remaining:[],rearmed:[]};
 if(after!=null&&(typeof after!=='string'||!PERSON_ID.test(after)))return {outcome:'refused',problems:['film_person_invalid'],writes:false,written:[],already:[],moved:[],remaining:[],rearmed:[]};
 const page=pageSizeOf(maxPersons);
 const pin={filmPerson:preflight.facts.filmPersonMarker.generation,person:preflight.facts.personAuthority.generation};
 const slice=list.filter(item=>!after||item.id>after);
 const batch=slice.slice(0,page);
 const remaining=slice.slice(page);
 const written=[],already=[],moved=[],rearmed=[];
 for(const entry of batch){
  const result=await demoteOne(env,entry,{at,pin});
  if(result.state==='written'){written.push(result.id);if(result.rearmed)rearmed.push(result.id);}
  else if(result.state==='already')already.push(result.id);
  else moved.push({id:result.id,reason:result.reason||result.state});
 }
 const remainingIds=remaining.map(item=>item.id);
 const cursor=batch.length?batch[batch.length-1].id:after;
 const writes=written.length>0;
 return {
  outcome:remainingIds.length?'stopped':'applied',
  writes,
  reason:remainingIds.length?'page_limit':undefined,
  cursor,
  written,already,moved,remaining:remainingIds,rearmed,
  allowlistDigest:digest,
  facts:preflight.facts
 };
}

export async function retireCompatibilityProjection(env,{by,at,goReference}={}){
 const problems=timeProblems(at);
 if(typeof goReference!=='string'||!GO_REFERENCE.test(goReference))problems.push('go_reference_missing');
 if(typeof by!=='string'||!by||by.length>120)problems.push('invalid_operator');
 const preflight=await demotionPreflight(env,{now:at});
 if(problems.length)return {outcome:'refused',problems,writes:false,preflight};
 return {
  outcome:'refused',
  writes:false,
  problems:['projection_consumers_unreplaced'],
  reason:'person_table_still_identity_row',
  compatibilityProjection:preflight.facts.compatibilityProjection,
  peopleJson:preflight.facts.peopleJson,
  preserved:{personRecord:preflight.facts.counts.personRecord,redirects:preflight.facts.counts.redirects,merges:preflight.facts.counts.merges},
  preflight
 };
}
