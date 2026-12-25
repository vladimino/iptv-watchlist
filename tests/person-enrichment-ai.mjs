// AIR-756: Workers AI fallback contract, offline. No model is called; the runner is a stub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {assertModel,buildPrompt,validateBatch,costOf,runBatch,evaluate,inputDigest,scriptOf,DEFAULT_MODEL,RETIRED_MODELS,PRICING,MAX_BATCH} from '../src/person-enrichment-ai.js';

const fixture=JSON.parse(fs.readFileSync('tests/fixtures/person-name-eval.json','utf8'));
const items=fixture.items.map(({id,original,aliases})=>({id,original,aliases}));
const expected=Object.fromEntries(fixture.items.map(item=>[item.id,item.expected]));

// lifecycle: retired and unpriced models are refused, the default is priced
assert.throws(()=>assertModel('@cf/qwen/qwen3-30b-a3b-fp8'),{code:'person_ai_model_retired'});
for(const model of RETIRED_MODELS)assert.throws(()=>assertModel(model),{code:'person_ai_model_retired'});
assert.throws(()=>assertModel('@cf/unknown/model'),{code:'person_ai_model_unpriced'});
assert.equal(assertModel(DEFAULT_MODEL),DEFAULT_MODEL);
assert.ok(!RETIRED_MODELS.includes(DEFAULT_MODEL)&&PRICING[DEFAULT_MODEL]);

// prompt: compact, stable ids, bounded
const prompt=buildPrompt(items);
assert.equal(prompt.user.split('\n').length,items.length);
assert.ok(prompt.user.includes('person:eval/3'));
assert.throws(()=>buildPrompt([]),{code:'person_ai_batch_size'});
assert.throws(()=>buildPrompt(Array.from({length:MAX_BATCH+1},(_,i)=>({id:'p'+i,original:'X'}))),{code:'person_ai_batch_size'});

// validation: per item, POSITIONAL, never per batch
const good=fixture.items.map(item=>({id:item.id,ru:item.expected[0],confidence:'high'}));
assert.equal(validateBatch(items,JSON.stringify(good)).complete,true);
assert.equal(validateBatch(items,'```json\n'+JSON.stringify(good)+'\n```').accepted.length,6,'fenced json is tolerated');
assert.equal(validateBatch(items,'not json').accepted.length,0);assert.equal(validateBatch(items,'not json').retry.length,6);
assert.equal(validateBatch(items,'{"a":1}').rejected[0].reason,'not_array');
// reordered: the answers of two known ids swapped are NOT accepted, every in-position item stays usable
const swapped=[...good];[swapped[1],swapped[2]]=[swapped[2],swapped[1]];
const sw=validateBatch(items,swapped);
assert.deepEqual(sw.accepted.map(a=>a.id),[good[0].id,good[3].id,good[4].id,good[5].id]);
assert.deepEqual(sw.rejected.map(r=>r.reason),['reordered','reordered']);assert.deepEqual(sw.retry.sort(),[good[1].id,good[2].id].sort());
const reversed=validateBatch(items,[...good].reverse());
assert.equal(reversed.accepted.length,0);assert.equal(reversed.retry.length,6);assert.ok(reversed.rejected.every(r=>r.reason==='reordered'));
// a missing item is retried, the others are usable
const missing=validateBatch(items,good.slice(0,5));assert.equal(missing.accepted.length,5);assert.deepEqual(missing.retry,[good[5].id]);
// unknown id in the middle, wrong script, null, low confidence: independent
const mixed=[good[0],{id:good[1].id,ru:'Sandra Bullock',confidence:'high'},{id:good[2].id,ru:null,confidence:'high'},{id:'person:eval/zzz',ru:'Икс',confidence:'high'},{id:good[4].id,ru:'Кэн Ватанабэ',confidence:'low'},good[5]];
const partial=validateBatch(items,mixed);
assert.deepEqual(partial.accepted.map(a=>a.id),[good[0].id,good[5].id]);
assert.deepEqual(new Set(partial.rejected.map(r=>r.reason)),new Set(['not_cyrillic','null_name','unknown_id','low_confidence']));
assert.deepEqual(partial.retry.sort(),[good[1].id,good[3].id,good[4].id].sort(),'the null answer is final; wrong, unanswered and low-confidence items are retried');
assert.equal(partial.complete,false);
// a duplicated id is ambiguous whatever the first answer was: neither is accepted and the id is retried (even when the first was null)
const dupNull=validateBatch(items,[good[0],{id:good[1].id,ru:null,confidence:'high'},{id:good[1].id,ru:'Сандра Буллок',confidence:'high'},...good.slice(2)]);
assert.ok(dupNull.retry.includes(good[1].id),'a duplicate whose first answer is null is retried');assert.equal(dupNull.complete,false);
assert.ok(!dupNull.accepted.some(a=>a.id===good[1].id));assert.deepEqual(dupNull.rejected.filter(r=>r.reason==='duplicate_id').map(r=>r.id),[good[1].id]);
const dupGood=validateBatch(items,[good[0],good[0],...good.slice(1)]);assert.ok(dupGood.retry.includes(good[0].id));assert.ok(!dupGood.accepted.some(a=>a.id===good[0].id));
// shape checks
for(const [ru,reason] of [['Bruce Уиллис','mixed_script'],['Брюс <b>','mixed_script'],['Б'.repeat(121),'too_long'],[7,'bad_schema'],['  ','empty'],['Брюс  Уиллис Один Два Три Четыре Пять','too_many_words']]){
 const verdict=validateBatch(items,[{id:good[0].id,ru,confidence:'high'},...good.slice(1)]);
 assert.equal(verdict.rejected.find(r=>r.id===good[0].id)?.reason,reason,String(reason));
}
assert.equal(validateBatch(items,[null,{}]).rejected.length,2);
// a nickname in guillemets is part of the name; an unpaired or leading-only mark is not accepted
const named=ru=>validateBatch(items,[{id:good[0].id,ru,confidence:'high'},...good.slice(1)]);
assert.equal(named('Крейг «Радио Мэн» Кастальдо').accepted.find(a=>a.id===good[0].id)?.value,'Крейг «Радио Мэн» Кастальдо');
for(const ru of ['Крейг «Радио Кастальдо','Крейг Радио» Кастальдо','Крейг »Радио« Кастальдо','«»'])assert.ok(!named(ru).accepted.some(a=>a.id===good[0].id),ru);
// the check is shape and script only: an accepted name says nothing about semantic quality, and is labelled so
assert.equal(validateBatch(items,JSON.stringify(good)).accepted[0].quality,'shape_only');
// the prompt carries the script of the original and a hint when supplied
assert.equal(scriptOf('송강호'),'hangul');assert.equal(scriptOf('ทอนี่'),'thai');assert.equal(scriptOf('渡辺謙'),'han');assert.equal(scriptOf('ケン'),'kana');assert.equal(scriptOf('Bruce'),'latin');
assert.ok(buildPrompt(items).user.includes('"script":"hangul"'));assert.ok(buildPrompt([{id:'p',original:'X',hint:'korean actor'}]).user.includes('"hint":"korean actor"'));
// the input digest binds model, prompt version and the exact input lines
const d1=await inputDigest({model:DEFAULT_MODEL,items}),d2=await inputDigest({model:DEFAULT_MODEL,items});
assert.equal(d1,d2);assert.equal(d1.length,64);
assert.notEqual(d1,await inputDigest({model:'@cf/qwen/qwen3.8-27b',items}));assert.notEqual(d1,await inputDigest({model:DEFAULT_MODEL,promptVersion:'pn-ai-2',items}));assert.notEqual(d1,await inputDigest({model:DEFAULT_MODEL,items:items.slice(1)}));

// cost: provided usage is kept as it came, missing usage is UNKNOWN, never a measured zero
const usage={prompt_tokens:1000,completion_tokens:500};
const cost=costOf(DEFAULT_MODEL,usage);
assert.equal(cost.known,true);assert.ok(Math.abs(cost.usd-(1000*0.1+500*0.3)/1e6)<1e-12);assert.deepEqual(cost.usage,usage);
assert.ok(Math.abs(cost.neurons-(1000*9091+500*27273)/1e6)<1e-9);
for(const missing of [undefined,null,{},{prompt_tokens:10},{prompt_tokens:'x',completion_tokens:1}]){const unknown=costOf(DEFAULT_MODEL,missing);assert.equal(unknown.known,false);assert.equal(unknown.usd,null);assert.equal(unknown.inputTokens,null);}
assert.equal(costOf(DEFAULT_MODEL,{prompt_tokens:0,completion_tokens:0}).known,true,'a reported zero is a measurement');
assert.throws(()=>costOf('@cf/qwen/qwen3-30b-a3b-fp8',usage));

// a batch through an injected runner, and the evaluation
let calls=0;
const runner=async(model,body)=>{calls++;assert.equal(model,DEFAULT_MODEL);assert.equal(body.temperature,0);assert.equal(body.messages.length,2);return {response:JSON.stringify(good),usage:{prompt_tokens:420,completion_tokens:180}};};
const batch=await runBatch({runner,items});
assert.equal(calls,1);assert.equal(batch.complete,true);assert.equal(batch.promptVersion,'pn-ai-1');assert.equal(batch.inputDigest,d1);
const report=evaluate(items,expected,batch);
assert.equal(report.quality,1);assert.ok(report.perItemUsd>0&&report.perItemUsd<0.0001,'per item cost: '+report.perItemUsd);
await assert.rejects(()=>runBatch({runner:async()=>{throw new Error('must not run');},model:'@cf/qwen/qwen3-30b-a3b-fp8',items}),{code:'person_ai_model_retired'});
const bad=evaluate(items,expected,validateBatch(items,[{id:good[0].id,ru:'Вилли Брюс',confidence:'high'}]));
assert.equal(bad.wrong,1);assert.equal(bad.missing,5);
// evaluation of a run without usage reports unknown cost, not zero
const noUsage=await runBatch({runner:async()=>({response:JSON.stringify(good)}),items});
assert.equal(evaluate(items,expected,noUsage).usd,null);assert.equal(noUsage.cost.known,false);
// AIR-1003: the configured model answers an OpenAI chat completion; the text is `choices[0].message.content` (the shape of the Workers AI output schema)
const completion=(content,{finish_reason='stop',refusal=null}={})=>({id:'chatcmpl-1',object:'chat.completion',created:1,model:DEFAULT_MODEL,choices:[{index:0,message:{role:'assistant',content,refusal},finish_reason,logprobs:null}],usage:{prompt_tokens:420,completion_tokens:180,total_tokens:600}});
let sent;
const chat=await runBatch({runner:async(model,body)=>{sent=body;return completion(JSON.stringify(good));},items});
assert.equal(chat.accepted.length,6);assert.equal(chat.complete,true);assert.equal(chat.unusable,null);assert.equal(chat.cost.outputTokens,180);
assert.deepEqual(sent.chat_template_kwargs,{enable_thinking:false});
const full=Array.from({length:MAX_BATCH},(_,i)=>({id:'person:h/'+String(i).padStart(64,'0'),original:'Name '+i}));
await runBatch({runner:async(model,body)=>{sent=body;return completion('[]');},items:full});
assert.ok(sent.max_completion_tokens>=MAX_BATCH*120,'room for a full batch: '+sent.max_completion_tokens);assert.equal(sent.max_tokens,undefined);
for(const [output,reason] of [[completion(JSON.stringify(good).slice(0,80),{finish_reason:'length'}),'truncated'],[completion(null,{finish_reason:'length'}),'truncated'],[completion(null),'no_content'],[completion(null,{refusal:'I cannot help with that'}),'refusal'],[completion(null,{finish_reason:'content_filter'}),'content_filter'],[{choices:[]},'no_content'],[{},'unknown_shape'],[completion('Sorry'),'malformed_json'],[completion('[]'),'no_usable_item']]){
 const verdict=await runBatch({runner:async()=>output,items});
 assert.equal(verdict.unusable,reason);assert.equal(verdict.accepted.length,0);assert.equal(verdict.retry.length,6,reason);
 assert.equal(verdict.batchFailure,reason==='no_usable_item'?null:reason);
}
// a well-formed answer whose items are low confidence, invalid or null is not a broken response, also for a single-Person retry
for(const entry of [{ru:good[0].ru,confidence:'low'},{ru:'Bruce',confidence:'high'},{ru:'',confidence:'high'},{ru:null,confidence:'low'}]){
 const verdict=await runBatch({runner:async()=>completion(JSON.stringify([{id:good[0].id,...entry}])),items:items.slice(0,1)});
 assert.equal(verdict.unusable,null,JSON.stringify(entry));assert.equal(verdict.batchFailure,null);
}
// nothing positionally recognisable is broken
for(const answer of [[...good].reverse(),[{id:'person:eval/zzz',ru:'Икс',confidence:'high'}],[null,{}]])assert.equal((await runBatch({runner:async()=>completion(JSON.stringify(answer)),items})).unusable,'no_usable_item');
// a format fault is broken and counts no attempt: wrong field names or values
for(const entry of [{name_ru:good[0].ru,confidence:'high'},{ru:good[0].ru,confidence:'High'},{ru:good[0].ru},{ru:null}]){
 const verdict=await runBatch({runner:async()=>completion(JSON.stringify([{id:good[0].id,...entry}])),items:items.slice(0,1)});
 assert.equal(verdict.unusable,'bad_schema',JSON.stringify(entry));assert.deepEqual(verdict.attempted,[]);assert.equal(verdict.accepted.length,0);
}
// a dropped entry counts for the dropped id only, never for the reordered ones behind it; a single empty answer counts
const dropped=await runBatch({runner:async()=>completion(JSON.stringify(good.filter((_,i)=>i!==1))),items});
assert.deepEqual(dropped.attempted,[good[1].id]);assert.equal(dropped.retry.length,5);
assert.deepEqual((await runBatch({runner:async()=>completion('[]'),items:items.slice(0,1)})).attempted,[good[0].id]);
assert.deepEqual((await runBatch({runner:async()=>completion('[]'),items})).attempted,[]);
// usage is read where the choices are
const nested=await runBatch({runner:async()=>({result:completion(JSON.stringify(good))}),items});
assert.equal(nested.accepted.length,6);assert.equal(nested.cost.known,true);assert.equal(nested.cost.outputTokens,180);
console.log('person enrichment ai: ok');
