// AIR-756 (ADR 0236 section 7). The Workers AI fallback for a Russian display name of a HISTORICAL Person with no sufficient owner/external name. DORMANT: the Person lane calls it only with the `person` scope on and a runner present, and
// the scope row is absent in production. The model call is the native `env.AI.run` binding (`nativeRunner`) inside the drain's durable Workflow step; this module builds the compact prompt, validates the answer item by item and accounts tokens and cost.
import {clean,hasCyrillic,causeDigest} from './person-enrichment-plan.js';
import {FIRST_VOICE} from './domain/person-name-check.js';

export const PROMPT_VERSION='pn-ai-1';
// Model lifecycle (dated evidence: docs/evidence/film-person/2026-12-05-workers-ai-model-lifecycle.md). Qwen3 30B stopped answering on 2026-11-20 (HTTP 410, code 5028) and must never be configured.
export const RETIRED_MODELS=Object.freeze(['@cf/qwen/qwen3-30b-a3b-fp8','@cf/qwen/qwq-32b','@cf/meta/llama-3.1-8b-instruct-fp8','@cf/meta/llama-3.2-1b-instruct','@cf/meta/llama-3.2-3b-instruct','@cf/deepseek-ai/deepseek-r1-distill-qwen-32b','@cf/zai-org/glm-5.2','@cf/zai-org/glm-5.3-flash']);
// USD per million tokens, from the Workers AI pricing page on 2026-12-05 (the DeepSeek entry, for the name check of ADR 0296: 2026-12-25). Billing is in neurons ($0.011 per 1,000); the 10,000 neurons/day free allocation is NOT a throttle and is not modelled.
export const PRICING=Object.freeze({
 '@cf/deepseek-ai/deepseek-v4.1-flash-1214':{input:0.300,output:1.200,neuronsInput:27273,neuronsOutput:109091},
 '@cf/google/gemma-4-26b-a4b-it':{input:0.100,output:0.300,neuronsInput:9091,neuronsOutput:27273},
 '@cf/qwen/qwen3.8-27b':{input:0.450,output:3.200,neuronsInput:40909,neuronsOutput:290909},
});
// The native Workers AI runner, or null when the Worker has no `AI` binding. Building it calls nothing: the model is invoked only by `runBatch` for an eligible Person of an enabled scope.
export const nativeRunner=env=>env&&env.AI&&typeof env.AI.run==='function'?(model,input)=>env.AI.run(model,input):null;
export const DEFAULT_MODEL='@cf/google/gemma-4-26b-a4b-it';
export const MAX_BATCH=20;
// Owner decision 2026-12-25 (ADR 0236 amendment): the first ask of one input goes to DEFAULT_MODEL; after an answer that did not settle the Person the next ask goes to this stronger model (the first voice of the name check).
export const STRONG_MODEL=FIRST_VOICE;
// How each priced model is told not to reason: gemma and qwen take `chat_template_kwargs.enable_thinking`, DeepSeek takes `reasoning_effort`.
export const requestFor=model=>model===STRONG_MODEL?{reasoning_effort:'none'}:{chat_template_kwargs:{enable_thinking:false}};
// AIR-1003 (owner decision): after this many readable answers that did not settle the Person, the model is not asked about the same input again. A broken response or a thrown runner is not an attempt.
export const ATTEMPT_CAP=5;
// The second cap (owner decision): after this many BROKEN answers to a request for one Person alone (wrong id, prose, malformed or cut JSON, refused, filtered, wrong shape) the model is not asked about that input again.
// A thrown runner and a broken answer to a batch of several Persons count for nobody.
export const BROKEN_CAP=20;

export function assertModel(model){
 if(RETIRED_MODELS.includes(model))throw Object.assign(new Error('person_ai_model_retired'),{code:'person_ai_model_retired',model});
 if(!PRICING[model])throw Object.assign(new Error('person_ai_model_unpriced'),{code:'person_ai_model_unpriced',model});
 return model;
}
// items: [{id, original, aliases?, script?, hint?}] with stable ids (the Person id). Compact and structured: one JSON line per Person. The script of the original (hangul, thai, han, kana, latin, other) and an optional language hint are
// facts of the INPUT, so the model is told what alphabet it is transliterating; no model decides identity.
export function scriptOf(text){
 const value=String(text||'');
 if(/[\uAC00-\uD7AF]/.test(value))return 'hangul';
 if(/[\u0E00-\u0E7F]/.test(value))return 'thai';
 if(/[\u3040-\u30FF]/.test(value))return 'kana';
 if(/[\u3400-\u9FFF]/.test(value))return 'han';
 if(/[A-Za-z]/.test(value))return 'latin';
 return 'other';
}
export function buildPrompt(items,{promptVersion=PROMPT_VERSION}={}){
 if(!items.length||items.length>MAX_BATCH)throw Object.assign(new Error('person_ai_batch_size'),{code:'person_ai_batch_size'});
 const lines=items.map(item=>JSON.stringify({id:item.id,name:clean(item.original),script:item.script||scriptOf(item.original),alt:(item.aliases||[]).map(clean).filter(Boolean).slice(0,3),...(item.hint?{hint:clean(item.hint)}:{})}));
 return {
  version:promptVersion,
  system:'You transliterate or translate personal names of film people into their standard Russian spelling. Answer with a JSON array only, one object per input IN THE SAME ORDER: {"id":string,"ru":string|null,"confidence":"high"|"low"}. Use null when you do not know a standard Russian spelling. Never invent a name, never return Latin or other scripts in "ru".',
  user:lines.join('\n'),
  inputLines:lines,
 };
}
// The exact input digest: the model, the prompt version and the ordered input lines. A stored answer is current only for the same digest, not for the prompt version alone.
export async function inputDigest({model,promptVersion=PROMPT_VERSION,items}){
 return causeDigest({model,promptVersion,lines:buildPrompt(items,{promptVersion}).inputLines});
}
// Strict per-item validation, POSITIONAL: the answer for item i must be the i-th array entry and carry that item's id. An entry that is not in its position (reordered), has an unknown id, repeats an id, is malformed, null or low
// confidence leaves every OTHER item usable. Ids that are not both answered and valid are retried, except a null answer which is final. NOTE: this checks shape and script only; it says nothing about the semantic quality of a name.
export function validateBatch(items,raw){
 let parsed;
 try{const text=typeof raw==='string'?raw.trim().replace(/^```(?:json)?\s*|\s*```$/g,''):raw;parsed=typeof text==='string'?JSON.parse(text):text;}catch{return {accepted:[],retry:items.map(item=>item.id),rejected:[{id:null,reason:'malformed_json'}],attempted:[],complete:false};}
 if(!Array.isArray(parsed))return {accepted:[],retry:items.map(item=>item.id),rejected:[{id:null,reason:'not_array'}],attempted:[],complete:false};
 const known=new Set(items.map(item=>item.id));
 const counts={};
 for(const entry of parsed){const id=entry&&typeof entry.id==='string'?entry.id:null;if(id)counts[id]=(counts[id]||0)+1;}
 const rejected=[],accepted=[],finalNull=[],attempted=[];
 parsed.forEach((entry,index)=>{
  const id=entry&&typeof entry.id==='string'?entry.id:null;
  if(!id||!known.has(id)){rejected.push({id,reason:'unknown_id'});return;}
  if(counts[id]>1){if(!rejected.some(item=>item.id===id&&item.reason==='duplicate_id'))rejected.push({id,reason:'duplicate_id'});return;}
  if(items[index]?.id!==id){rejected.push({id,reason:'reordered'});return;}
  // only an entry of the asked shape is an answer: `ru` a string or null, `confidence` exactly high or low. Anything else is a format fault of the response, not a fact about the Person
  if(!schemaValid(entry)){rejected.push({id,reason:'bad_schema'});return;}
  if(entry.ru===null){finalNull.push(id);rejected.push({id,reason:'null_name'});return;}
  const verdict=checkName(entry);
  if(!verdict.ok){rejected.push({id,reason:verdict.reason});attempted.push(id);return;}
  if(entry.confidence!=='high'){rejected.push({id,reason:'low_confidence'});attempted.push(id);return;}
  accepted.push({id,value:verdict.value,confidence:'high',quality:'shape_only'});
 });
 const settled=new Set([...accepted.map(entry=>entry.id),...finalNull]);
 const retry=items.map(item=>item.id).filter(id=>!settled.has(id));

 // AIR-1003: `attempted` are the unsettled ids this response counts against: a well-formed entry in position with a low-confidence or invalid name, or an id the array left out. An omission counts only when the array is
 // otherwise readable (every entry is a well-formed answer for a known id, and something is recognisable, or it is the empty answer for a single Person). Reordered and duplicate entries count for nobody.
 const recognised=accepted.length>0||finalNull.length>0||attempted.length>0||(items.length===1&&parsed.length===0);
 if(recognised&&parsed.every(entry=>entry&&known.has(entry.id)&&schemaValid(entry))){const present=new Set(parsed.map(entry=>entry.id));attempted.push(...retry.filter(id=>!present.has(id)));}
 return {accepted,retry,rejected,attempted,recognised,complete:retry.length===0};
}
const schemaValid=entry=>(entry.ru===null||typeof entry.ru==='string')&&(entry.confidence==='high'||entry.confidence==='low');
function checkName(entry){
 const value=clean(entry.ru);
 if(!value)return {ok:false,reason:'empty'};
 if(value.length>120)return {ok:false,reason:'too_long'};
 if(!hasCyrillic(value))return {ok:false,reason:'not_cyrillic'};
 if(/[A-Za-z\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF0-9<>{}\[\]"]/.test(value))return {ok:false,reason:'mixed_script'};
 // Guillemets hold a nickname («Радио Мэн»): allowed only as closed, non-empty pairs after the first letter.
 if(!/^[\u0400-\u04FF](?:[\u0400-\u04FF .'’\-]|«[\u0400-\u04FF][\u0400-\u04FF .'’\-]*»)*$/.test(value))return {ok:false,reason:'bad_characters'};
 if(value.split(' ').length>6)return {ok:false,reason:'too_many_words'};
 return {ok:true,value};
}
// Unknown usage is UNKNOWN, never a measured zero. Provided usage (including billable tokens when the provider reports them) is kept as it came.
export function costOf(model,usage){
 const price=PRICING[assertModel(model)];
 const input=usage?.prompt_tokens??usage?.inputTokens,output=usage?.completion_tokens??usage?.outputTokens;
 if(!Number.isFinite(Number(input))||!Number.isFinite(Number(output))||input===undefined||output===undefined||input===null||output===null)return {known:false,inputTokens:null,outputTokens:null,usd:null,neurons:null,usage:usage??null};
 return {known:true,inputTokens:Number(input),outputTokens:Number(output),usd:(input*price.input+output*price.output)/1e6,neurons:(input*price.neuronsInput+output*price.neuronsOutput)/1e6,usage};
}
// The answer text of one model response. The configured models answer an OpenAI chat completion (`choices[0].message.content`); older Workers AI models answer `{response}`. A completion that was cut off, refused,
// filtered or empty has no answer to validate: `failure` names why, and every id of the batch is retried.
export function readReply(output){
 const choices=output?.choices??output?.result?.choices;
 if(Array.isArray(choices)){
  const choice=choices[0],message=choice?.message;
  if(choice?.finish_reason==='length')return {raw:null,failure:'truncated'};
  if(choice?.finish_reason==='content_filter')return {raw:null,failure:'content_filter'};
  if(message?.refusal)return {raw:null,failure:'refusal'};
  return typeof message?.content==='string'&&message.content.trim()?{raw:message.content,failure:null}:{raw:null,failure:'no_content'};
 }
 const raw=output?.response??output?.result?.response??output?.result??null;
 return raw===null?{raw,failure:'unknown_shape'}:{raw,failure:null};
}
// Room for the longest ids and names of a full batch. It is an upper bound only: the billed cost follows the tokens actually generated.
export const maxTokensFor=count=>Math.min(4096,256+count*150);
// One batch through an injected runner: runner(model,{messages}) -> chat completion or {response|result}, with usage. Nothing is retried here (the durable step owns retry); the outcome says which ids to retry.
// `batchFailure` says the response as a whole could not be read. `unusable` marks a broken response (warned and counted): unreadable, an entry of the wrong shape, or an array with nothing recognisable. A well-formed
// answer whose items are null, low confidence or invalid is an ordinary per-item result, and so is an empty array for a single Person. `attempted` are the ids the response counts an attempt against.
export async function runBatch({runner,model=DEFAULT_MODEL,items,promptVersion=PROMPT_VERSION,request=requestFor(model)}){
 assertModel(model);
 const prompt=buildPrompt(items,{promptVersion});
 const digest=await inputDigest({model,promptVersion,items});
 const output=await runner(model,{messages:[{role:'system',content:prompt.system},{role:'user',content:prompt.user}],max_completion_tokens:maxTokensFor(items.length),temperature:0,
  // The priced models reason by default and their reasoning tokens are spent from that bound. `request` turns it off the way the model takes it (gemma, qwen: `chat_template_kwargs.enable_thinking`; DeepSeek: `reasoning_effort`).
  ...request});
 const {raw,failure}=readReply(output);
 const {recognised=false,...verdict}=failure?{accepted:[],retry:items.map(item=>item.id),rejected:[{id:null,reason:failure}],attempted:[],complete:false}:validateBatch(items,raw);
 const batchFailure=failure??verdict.rejected.find(entry=>entry.reason==='malformed_json'||entry.reason==='not_array')?.reason??null;
 const unusable=batchFailure??(verdict.rejected.some(entry=>entry.reason==='bad_schema')?'bad_schema':recognised?null:'no_usable_item');
 return {...verdict,batchFailure,unusable,model,promptVersion:prompt.version,inputDigest:digest,cost:costOf(model,output?.usage??output?.result?.usage)};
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
 return {items:items.length,correct,wrong,missing,quality:items.length?correct/items.length:0,usd:verdict.cost?.usd??null,perItemUsd:items.length&&verdict.cost?.usd!=null?verdict.cost.usd/items.length:null};
}
