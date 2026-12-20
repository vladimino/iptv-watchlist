// AIR-739 (ADR 0247 decision 7, ADR 0268): the OWNER-GATED operator that inserts the first open Catalog Enrichment episode row.
// DORMANT: nothing in the Worker imports it and a deploy never runs it. `openAdmission` is the one INSERT (`lower_gen = attempt_gen+1` in that statement).
// It is executed only by the production CLI under an exact owner L3 GO. It starts no producer, sets no flag, applies no migration and does not re-apply 0088.
import {database,one} from './film-person-authority.js';
import {readEventAuthority,eventRoute} from './event-authority.js';
import {episodeSchema,openAdmission} from './catalog-enrichment-episode-d1.js';
import {readControl,LEASE_PROJECTION} from './catalog-enrichment-store.js';

export const MIN_SCHEMA_VERSION=88;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GO_REFERENCE=/^https:\/\/[^\s]{8,300}$/;
const instant=value=>typeof value==='string'&&ISO.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString()===value;

function validInput({by,at,goReference}){
 const problems=[];
 if(!instant(at))problems.push('invalid_time');
 if(typeof goReference!=='string'||!GO_REFERENCE.test(goReference))problems.push('go_reference_missing');
 if(typeof by!=='string'||!by||by.length>120)problems.push('invalid_operator');
 return problems;
}

export async function episodeAdmissionPreflight(env,{now=new Date().toISOString()}={}){
 const handle=database(env);
 const problems=[],facts={};
 if(!handle){problems.push('unavailable');return {ok:false,problems,facts};}
 try{
  const version=(await one(handle,'SELECT version FROM schema_contract WHERE id=1'))?.version;
  facts.schemaVersion=version==null?null:Number(version);
  facts.episodeSchema=await episodeSchema(handle);
  if(facts.episodeSchema!=='active')problems.push('schema_not_applied');
  try{
   facts.eventsRoute=eventRoute(await readEventAuthority(env));
   if(facts.eventsRoute!=='d1')problems.push('authority_not_d1');
  }catch{facts.eventsRoute='unreadable';problems.push('authority_unavailable');}
  const open=await one(handle,'SELECT lower_gen FROM catalog_enrichment_episode WHERE closed_through IS NULL',[]);
  facts.openLowerGen=open?Number(open.lower_gen):null;
  const count=await one(handle,'SELECT COUNT(*) AS n FROM catalog_enrichment_episode',[]);
  facts.episodeRows=Number(count?.n||0);
  const run=await one(handle,'SELECT attempt_gen,lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);
  const gen=Number(run?.attempt_gen);
  facts.attemptGen=Number.isInteger(gen)&&gen>=1?gen:null;
  facts.lease=run?.lease_id&&run.lease_until&&run.lease_until>now?{until:run.lease_until}:null;
  try{
   const control=await readControl(env);
   facts.control={state:control.state,present:control.present,generation:control.generation,revision:control.revision};
  }catch{facts.control={state:'unreadable'};}
 }catch{
  problems.push('unavailable');
  return {ok:false,problems,facts};
 }
 return {ok:problems.length===0,problems,facts};
}

// -> {opened, lowerGen?, reason?, already?}
export async function admitEpisode(env,{now,by,goReference}){
 const problems=validInput({by,at:now,goReference});
 if(problems.length)return {opened:false,reason:problems[0]};
 const preflight=await episodeAdmissionPreflight(env,{now});
 if(!preflight.ok)return {opened:false,reason:preflight.problems[0],problems:preflight.problems,facts:preflight.facts};
 if(preflight.facts.openLowerGen!=null)return {opened:true,lowerGen:preflight.facts.openLowerGen,already:true};
 const out=await openAdmission(env,{now});
 return out.opened?{opened:true,lowerGen:out.lowerGen,already:false}:{opened:false,reason:out.reason,facts:preflight.facts};
}
