// AIR-756 (ADR 0236 section 5-7). ONE unit of Person Enrichment: look a proven key up, decide the name by the hierarchy, write it through an INJECTED fenced writer (in production: mutatePerson / recordPersonState under the lease,
// control generation and plan_epoch guards) and record the guarded outcome. DORMANT: nothing in the Worker imports this module. Nothing here reads or writes when the `person` scope is off.
import {decideName,sufficient,aiEligible,mayReplace,retryAt as backoff,recheckAt,causeDigest} from './person-enrichment-plan.js';
import {lookup} from './person-enrichment-sources.js';
import {runBatch,PROMPT_VERSION,DEFAULT_MODEL} from './person-enrichment-ai.js';
import * as Store from './person-enrichment-store.js';

export const CODE_VERSION='pn-1';
// deps: {readPerson(env,personId)->{keys:{tmdb_person?,wikidata?},original,stored:{display?,class?,owner?},aliases?}, writeName(env,{personId,decision,guards,unitKey})->{written:boolean}, fetchImpl, aiRunner, now}
export async function stepWork(env,{work,deps,generation,leaseId,now}){
 const scope=await Store.readScope(env);
 if(!scope.activated||!scope.enabled)return {ran:false,reason:'scope_off'};
 const person=await deps.readPerson(env,work.personId);
 const done=outcome=>Store.recordOutcome(env,{work,outcome,generation,leaseId,now}).then(result=>({ran:true,outcome,...result}));
 if(!person)return done({status:'not_applicable',reason:'person_gone'});
 const key=work.source==='tmdb'?person.keys?.tmdb_person:person.keys?.wikidata;
 if(!key)return done({status:'not_applicable',reason:'no_proven_key',recheckAt:recheckAt(now,'absent')});
 const found=await lookup({source:work.source,key,fetchImpl:deps.fetchImpl});
 if(found.status==='failed'){
  const transport=found.reason==='transport'||/^http_(429|5)/.test(found.reason||'');
  return done({status:'due',reason:found.reason,failureClass:transport?'transport':'repairable',failureSignature:found.reason,retryAt:backoff(now,work.failures+1)});
 }
 if(found.status==='malformed')return done({status:'deferred_repair',reason:'malformed',failureClass:'repairable',failureSignature:'malformed',retryAt:backoff(now,work.failures+1)});
 if(found.status==='absent')return done({status:'complete',reason:'absent',recheckAt:recheckAt(now,'absent'),sourceVersion:'absent'});
 const stored=person.stored?{value:person.stored.display,class:person.stored.class}:null;
 const decision=decideName({original:found.original||person.original,candidates:found.candidates});
 const sourceVersion=await causeDigest({source:work.source,key,names:found.candidates.map(c=>[c.kind,c.value])});
 if(work.refreshEpoch>0&&sourceVersion===work.sourceVersion)return done({status:'complete',reason:'unchanged',sourceVersion,recheckAt:recheckAt(now,'complete'),codeVersion:CODE_VERSION});
 let written=false;
 if(decision.display){
  const incoming={value:decision.display.value,source:decision.display.source};
  if(!stored||mayReplace({value:stored.value,class:stored.class},incoming)){
   const result=await deps.writeName(env,{personId:work.personId,decision,guards:{generation,leaseId,planEpoch:work.planEpoch,refreshEpoch:work.refreshEpoch},unitKey:`enrich:pn:${work.personId}:name:${work.source}`});
   written=Boolean(result?.written);
  }
 }
 const hasName=decision.display&&sufficient({value:decision.display.value,source:decision.display.source,kind:'ru_label'});
 return done({status:decision.display?'complete':'complete_with_gaps',reason:written?'written':decision.display?'kept':'no_russian_name',sourceVersion,digest:sourceVersion,codeVersion:CODE_VERSION,recheckAt:recheckAt(now,hasName?'complete':'gaps'),gaps:decision.display?null:['no_russian_name']});
}
// The AI fallback for a batch of historical Persons whose lookups are all answered and none is sufficient. The caller supplies the facts it read; ineligible Persons are never sent.
export async function stepAi(env,{persons,deps,generation,leaseId,now,model=DEFAULT_MODEL}){
 const scope=await Store.readScope(env);
 if(!scope.activated||!scope.enabled)return {ran:false,reason:'scope_off'};
 const eligible=persons.filter(p=>aiEligible({cohort:p.cohort,hasSufficientName:p.hasSufficientName,lookups:p.lookups,original:p.original,aiVersion:p.aiVersion,currentVersion:PROMPT_VERSION}).eligible);
 if(!eligible.length)return {ran:false,reason:'none_eligible',skipped:persons.length};
 const verdict=await runBatch({runner:deps.aiRunner,model,items:eligible.map(p=>({id:p.personId,original:p.original,aliases:p.aliases}))});
 const written=[];
 for(const entry of verdict.accepted){
  const decision=decideName({candidates:[{value:entry.value,source:'ai',kind:'ru_translation'}],original:eligible.find(p=>p.personId===entry.id).original});
  const result=await deps.writeName(env,{personId:entry.id,decision,guards:{generation,leaseId},unitKey:`enrich:pn:${entry.id}:name:ai:${PROMPT_VERSION}`,provenance:{model,promptVersion:PROMPT_VERSION,confidence:entry.confidence}});
  if(result?.written)written.push(entry.id);
 }
 return {ran:true,written,retry:verdict.retry,rejected:verdict.rejected,cost:verdict.cost,model};
}
