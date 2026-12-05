// AIR-756: Workers AI fallback contract, offline. No model is called; the runner is a stub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {assertModel,buildPrompt,validateBatch,costOf,runBatch,evaluate,DEFAULT_MODEL,RETIRED_MODELS,PRICING,MAX_BATCH} from '../src/person-enrichment-ai.js';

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

// validation: per item, never per batch
const good=fixture.items.map(item=>({id:item.id,ru:item.expected[0],confidence:'high'}));
assert.equal(validateBatch(items,JSON.stringify(good)).complete,true);
assert.equal(validateBatch(items,'```json\n'+JSON.stringify(good)+'\n```').accepted.length,6,'fenced json is tolerated');
assert.equal(validateBatch(items,'not json').accepted.length,0);assert.equal(validateBatch(items,'not json').retry.length,6);
assert.equal(validateBatch(items,'{"a":1}').rejected[0].reason,'not_array');
const mixed=[good[0],{id:good[1].id,ru:'Sandra Bullock'},{id:good[2].id,ru:null},{id:'person:eval/zzz',ru:'Икс'},{id:good[3].id,ru:'周润发'},{id:good[4].id,ru:'Кэн Ватанабэ',confidence:'low'},{id:good[4].id,ru:'Другое'}];
const partial=validateBatch(items,mixed);
assert.deepEqual(partial.accepted.map(a=>a.id),[good[0].id],'duplicate drops BOTH answers of that id');
assert.deepEqual(new Set(partial.rejected.map(r=>r.reason)),new Set(['not_cyrillic','unknown_id','null_name','duplicate_id']));
assert.ok(partial.retry.includes(good[1].id)&&partial.retry.includes(good[3].id)&&partial.retry.includes(good[4].id)&&partial.retry.includes(good[5].id));
assert.ok(!partial.retry.includes(good[2].id),'a null answer is final, not retried');
assert.equal(partial.complete,false);
assert.equal(validateBatch(items,[{id:good[0].id,ru:'Bruce Уиллис'}]).rejected[0].reason,'mixed_script');
assert.equal(validateBatch(items,[{id:good[0].id,ru:'Брюс <b>'}]).rejected[0].reason,'mixed_script');
assert.equal(validateBatch(items,[{id:good[0].id,ru:'Б'.repeat(121)}]).rejected[0].reason,'too_long');
assert.equal(validateBatch(items,[{id:good[0].id,ru:7}]).rejected[0].reason,'not_string');
assert.equal(validateBatch(items,[{id:good[0].id,ru:'  '}]).rejected[0].reason,'empty');
assert.equal(validateBatch(items,[null,{}]).rejected.length,2);
// reordered answers are fine because ids are stable
assert.equal(validateBatch(items,[...good].reverse()).accepted.length,6);

// cost
const usage={prompt_tokens:1000,completion_tokens:500};
const cost=costOf(DEFAULT_MODEL,usage);
assert.ok(Math.abs(cost.usd-(1000*0.1+500*0.3)/1e6)<1e-12);
assert.ok(Math.abs(cost.neurons-(1000*9091+500*27273)/1e6)<1e-9);
assert.throws(()=>costOf('@cf/qwen/qwen3-30b-a3b-fp8',usage));

// a batch through an injected runner, and the evaluation
let calls=0;
const runner=async(model,body)=>{calls++;assert.equal(model,DEFAULT_MODEL);assert.equal(body.temperature,0);assert.equal(body.messages.length,2);return {response:JSON.stringify(good),usage:{prompt_tokens:420,completion_tokens:180}};};
const batch=await runBatch({runner,items});
assert.equal(calls,1);assert.equal(batch.complete,true);assert.equal(batch.promptVersion,'pn-ai-1');
const report=evaluate(items,expected,batch);
assert.equal(report.quality,1);assert.ok(report.perItemUsd>0&&report.perItemUsd<0.0001,'per item cost: '+report.perItemUsd);
await assert.rejects(()=>runBatch({runner:async()=>{throw new Error('must not run');},model:'@cf/qwen/qwen3-30b-a3b-fp8',items}),{code:'person_ai_model_retired'});
const bad=evaluate(items,expected,validateBatch(items,[{id:good[0].id,ru:'Вилли Брюс'}]));
assert.equal(bad.wrong,1);assert.equal(bad.missing,5);
console.log('person enrichment ai: ok');
