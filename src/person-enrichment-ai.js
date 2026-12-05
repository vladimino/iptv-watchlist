// AIR-756 (ADR 0236 section 7). The Workers AI fallback for a Russian display name of a HISTORICAL Person with no sufficient owner/external name. DORMANT: nothing in the Worker imports this module and no `AI` binding is
// declared. The model call is an INJECTED runner (`env.AI.run` inside a durable `step.do` in the Workflow); this module only builds the compact prompt, validates the answer item by item and accounts tokens and cost.
import {clean,hasCyrillic} from './person-enrichment-plan.js';

export const PROMPT_VERSION='pn-ai-1';
// Model lifecycle (dated evidence: docs/evidence/film-person/2026-12-05-workers-ai-model-lifecycle.md). Qwen3 30B stopped answering on 2026-11-20 (HTTP 410, code 5028) and must never be configured.
export const RETIRED_MODELS=Object.freeze(['@cf/qwen/qwen3-30b-a3b-fp8','@cf/qwen/qwq-32b','@cf/meta/llama-3.1-8b-instruct-fp8','@cf/meta/llama-3.2-1b-instruct','@cf/meta/llama-3.2-3b-instruct','@cf/deepseek-ai/deepseek-r1-distill-qwen-32b','@cf/zai-org/glm-5.2','@cf/zai-org/glm-5.3-flash']);
// USD per million tokens, from the Workers AI pricing page on 2026-12-05. Billing is in neurons ($0.011 per 1,000); the 10,000 neurons/day free allocation is NOT a throttle and is not modelled.
export const PRICING=Object.freeze({
 '@cf/google/gemma-4-26b-a4b-it':{input:0.100,output:0.300,neuronsInput:9091,neuronsOutput:27273},
 '@cf/qwen/qwen3.8-27b':{input:0.450,output:3.200,neuronsInput:40909,neuronsOutput:290909},
});
export const DEFAULT_MODEL='@cf/google/gemma-4-26b-a4b-it';
export const MAX_BATCH=20;

export function assertModel(model){
 if(RETIRED_MODELS.includes(model))throw Object.assign(new Error('person_ai_model_retired'),{code:'person_ai_model_retired',model});
 if(!PRICING[model])throw Object.assign(new Error('person_ai_model_unpriced'),{code:'person_ai_model_unpriced',model});
 return model;
}
// items: [{id, original, aliases?, hint?}] with stable ids (the Person id). Compact and structured: no free prose, one line per Person.
export function buildPrompt(items,{promptVersion=PROMPT_VERSION}={}){
 if(!items.length||items.length>MAX_BATCH)throw Object.assign(new Error('person_ai_batch_size'),{code:'person_ai_batch_size'});
 const lines=items.map(item=>JSON.stringify({id:item.id,name:clean(item.original),alt:(item.aliases||[]).map(clean).filter(Boolean).slice(0,3)}));
 return {
  version:promptVersion,
  system:'You transliterate or translate personal names of film people into their standard Russian spelling. Answer with a JSON array only, one object per input in the same order: {"id":string,"ru":string|null,"confidence":"high"|"low"}. Use null when you do not know a standard Russian spelling. Never invent a name, never return Latin or other scripts in "ru".',
  user:lines.join('\n'),
  inputDigestSource:lines,
 };
}
// Strict per-item validation. A batch is never accepted or rejected as a whole: every item is classified, a malformed or unknown item leaves the other items usable.
export function validateBatch(items,raw){
 const expected=new Map(items.map(item=>[item.id,item]));
 const results=[];
 const rejected=[];
 const duplicated=new Set();
 let parsed;
 try{const text=typeof raw==='string'?raw.trim().replace(/^```(?:json)?\s*|\s*```$/g,''):raw;parsed=typeof text==='string'?JSON.parse(text):text;}catch{return {accepted:[],retry:items.map(item=>item.id),rejected:[{id:null,reason:'malformed_json'}],complete:false};}
 if(!Array.isArray(parsed))return {accepted:[],retry:items.map(item=>item.id),rejected:[{id:null,reason:'not_array'}],complete:false};
 const seen=new Set();
 for(const entry of parsed){
  const id=entry&&typeof entry.id==='string'?entry.id:null;
  if(!id||!expected.has(id)){rejected.push({id,reason:'unknown_id'});continue;}
  if(seen.has(id)){rejected.push({id,reason:'duplicate_id'});duplicated.add(id);continue;}
  seen.add(id);
  const item=expected.get(id);
  const verdict=checkName(item,entry);
  if(verdict.ok)results.push({id,value:verdict.value,confidence:entry.confidence==='high'?'high':'low'});
  else rejected.push({id,reason:verdict.reason});
 }
 // an id answered twice is ambiguous: neither answer is accepted
 const accepted=results.filter(entry=>!duplicated.has(entry.id));
 const done=new Set([...accepted.map(entry=>entry.id),...rejected.filter(item=>item.reason==='null_name').map(item=>item.id)]);
 const retry=items.map(item=>item.id).filter(id=>!done.has(id));
 return {accepted,retry,rejected,complete:retry.length===0};
}
function checkName(item,entry){
 if(entry.ru===null)return {ok:false,reason:'null_name'};
 if(typeof entry.ru!=='string')return {ok:false,reason:'not_string'};
 const value=clean(entry.ru);
 if(!value)return {ok:false,reason:'empty'};
 if(value.length>120)return {ok:false,reason:'too_long'};
 if(!hasCyrillic(value))return {ok:false,reason:'not_cyrillic'};
 if(/[A-Za-z฀-๿぀-ヿ㐀-鿿가-힯0-9<>{}\[\]"]/.test(value))return {ok:false,reason:'mixed_script'};
 if(!/^[Ѐ-ӿ][Ѐ-ӿ .'’\-]*$/.test(value))return {ok:false,reason:'bad_characters'};
 if(value.split(' ').length>6)return {ok:false,reason:'too_many_words'};
 return {ok:true,value};
}
export function costOf(model,usage){
 const price=PRICING[assertModel(model)];
 const input=Number(usage?.prompt_tokens??usage?.inputTokens??0),output=Number(usage?.completion_tokens??usage?.outputTokens??0);
 return {inputTokens:input,outputTokens:output,usd:(input*price.input+output*price.output)/1e6,neurons:(input*price.neuronsInput+output*price.neuronsOutput)/1e6};
}
// One batch through an injected runner: runner(model,{messages}) -> {response|result, usage}. Nothing is retried here (the durable step owns retry); the outcome says which ids to retry.
export async function runBatch({runner,model=DEFAULT_MODEL,items,promptVersion=PROMPT_VERSION}){
 assertModel(model);
 const prompt=buildPrompt(items,{promptVersion});
 const output=await runner(model,{messages:[{role:'system',content:prompt.system},{role:'user',content:prompt.user}],max_tokens:Math.min(2048,60+items.length*60),temperature:0});
 const raw=output?.response??output?.result?.response??output?.result??null;
 const verdict=validateBatch(items,raw);
 return {...verdict,model,promptVersion:prompt.version,cost:costOf(model,output?.usage)};
}
// Offline evaluation over a fixture set: expected is Map id -> acceptable Russian spellings. Quality = accepted-and-correct / items; cost is the billable token cost, not the free allowance.
export function evaluate(items,expected,verdict){
 const byId=new Map(verdict.accepted.map(entry=>[entry.id,entry.value]));
 let correct=0,wrong=0,missing=0;
 for(const item of items){
  const got=byId.get(item.id);
  if(got===undefined){missing++;continue;}
  if((expected[item.id]||[]).includes(got))correct++;else wrong++;
 }
 return {items:items.length,correct,wrong,missing,quality:items.length?correct/items.length:0,usd:verdict.cost?.usd??0,perItemUsd:items.length?(verdict.cost?.usd??0)/items.length:0};
}
