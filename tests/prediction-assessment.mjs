// ADR 0132: the optional v2 assessment. Closed-key validation with every issue code, the preflight and the published contract. Synthetic data only; no model, network or production.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import {withTaskId,labelledApi} from './prediction-task-id-lib.mjs';

const w=await flowWorld({films:6});
sql(w.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.synopsis','A crew plans a robbery and a detective closes in.','$.genres',json('[\"Crime\",\"Thriller\"]'),'$.runtime',120,'$.directors',json('[\"A Director\"]'),'$.actors',json('[\"An Actor\"]'))");
vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
const call=async(name,args)=>{w.ctx.__a={name,args:withTaskId(name,args)};w.ctx.__env=w.env;const r=await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx);const res=r.result;return {isError:!!res.isError,data:res.structuredContent||null,text:res.content?.[0]?.text||''};};
const metadata={synopsis:'A crew plans a robbery and a detective closes in.',genres:['Crime'],runtime:120,directors:['A Director']};
const SECRET='SYNTHETIC-ASSESSMENT-TEXT';
const base=()=>({assessmentVersion:1,ratingBasis:SECRET+' premise and payoff',probability4PlusBasis:'Good fit, uncertain payoff',
 tasteSignals:[{direction:'supports',signal:'Causal puzzle',anchor:'plot mechanics'},{direction:'against',signal:'Slow third act'}],risks:[{risk:'Mixed payoff',severity:'medium'}],uncertainties:['Reception is mixed'],
 research:{status:'attempted_found',attempts:[{outcome:'blocked',ref:'https://example.com/blocked',note:'paywall'}]},
 sources:[{kind:'metadata',ref:'metadata:synopsis',usedFor:'premise'},{kind:'web_research',ref:'https://example.com/review',usedFor:'reception',access:'full_text'},{kind:'web_research',ref:'https://example.org/other',usedFor:'reception',access:'search_snippet'}],
 conflicts:[{topic:'Ending',positions:[{source:1,stance:'earned'},{source:2,stance:'weak'}],handling:'kept_unresolved'}],model:{status:'reported',id:'synthetic-model',version:'1'}});
const verdict=async(a,pred)=>{const r=await call('prediction_batch_validate',{items:[{filmId:'f1',prediction:pred||w.prediction,assessment:a,metadata}]});assert.equal(r.isError,false,r.text.slice(0,200));return r.data.results[0];};
const issues=async a=>(await verdict(a)).assessment.issues.map(x=>x.path+' '+x.code);
const same=(a,b)=>assert.equal(JSON.stringify(a),JSON.stringify(b));
const mutate=fn=>{const a=base();fn(a);return a;};

// 1. A valid assessment passes; an absent one is not checked; the retired prediction_validate is an unknown tool (ADR 0167).
{
 const ok=await verdict(base());assert.equal(ok.valid,true,JSON.stringify(ok.assessment));same(ok.assessment,{checked:true,issues:[]});
 const none=await call('prediction_batch_validate',{items:[{filmId:'f1',prediction:w.prediction}]});same(none.data.results[0].assessment,{checked:false,issues:[]});assert.equal(none.data.results[0].valid,true);
 w.ctx.__a={name:'prediction_validate',args:{prediction:w.prediction,assessment:base()}};w.ctx.__env=w.env;
 const single=await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx);assert.equal(single.error,'Unknown tool','prediction_validate is retired');
}
// 2. Every rule and issue code, at its path, without echoing a value.
{
 const cases=[
  [mutate(a=>{a.extra=SECRET;}),['assessment.extra unknown_field']],
  [mutate(a=>{delete a.assessmentVersion;}),['assessment.assessmentVersion required']],
  [mutate(a=>{a.assessmentVersion=2;}),['assessment.assessmentVersion invalid_version']],
  [mutate(a=>{a.ratingBasis='';}),['assessment.ratingBasis empty']],
  [mutate(a=>{a.ratingBasis='x'.repeat(701);}),['assessment.ratingBasis too_long']],
  [mutate(a=>{a.probability4PlusBasis=5;}),['assessment.probability4PlusBasis invalid_type']],
  [mutate(a=>{a.tasteSignals=Array.from({length:6},()=>({direction:'supports',signal:'s'}));}),['assessment.tasteSignals too_many']],
  [mutate(a=>{a.tasteSignals=[{direction:'sideways',signal:'s'}];}),['assessment.tasteSignals.direction invalid_enum']],
  [mutate(a=>{a.risks=[{risk:'r',severity:'low'},{risk:'r',severity:'low'},{risk:'r',severity:'low'},{risk:'r',severity:'low'}];}),['assessment.risks too_many']],
  [mutate(a=>{a.uncertainties=['u','u','u','u'];}),['assessment.uncertainties too_many']],
  [mutate(a=>{a.uncertainties=['x'.repeat(221)];}),['assessment.uncertainties too_long']],
  [mutate(a=>{delete a.research;}),['assessment.research required']],
  [mutate(a=>{a.research.status='maybe';}),['assessment.research.status invalid_enum']],
  [mutate(a=>{a.research.attempts=[{outcome:'blocked'},{outcome:'blocked'},{outcome:'blocked'},{outcome:'blocked'},{outcome:'blocked'}];}),['assessment.research.attempts too_many']],
  [mutate(a=>{a.research.attempts=[{outcome:'blocked',ref:'http://example.com/x'}];}),['assessment.research.attempts.ref invalid_ref']],
  [mutate(a=>{a.sources=a.sources.slice(0,1);}),['assessment.sources too_few','assessment.conflicts.positions.source out_of_range','assessment.conflicts.positions.source out_of_range']],
  [mutate(a=>{a.research.status='attempted_blocked';}),['assessment.research.status invalid_enum']],
  [mutate(a=>{a.research={status:'not_attempted',attempts:[{outcome:'blocked'}]};a.sources=[];a.conflicts=[];}),['assessment.research.attempts too_many']],
  [mutate(a=>{a.sources[0].access='full_text';}),['assessment.sources.access invalid_enum']],
  [mutate(a=>{delete a.sources[1].access;}),['assessment.sources.access required']],
  [mutate(a=>{a.sources[1].access='read_it';}),['assessment.sources.access invalid_enum']],
  [mutate(a=>{a.sources[1].ref='http://example.com/x';}),['assessment.sources.ref invalid_ref']],
  [mutate(a=>{a.sources[0].ref='metadata:credits';a.sources[1].ref='https://localhost/x';}),['assessment.sources.ref invalid_ref']],
  [mutate(a=>{a.sources[2]={...a.sources[1]};}),['assessment.sources invalid_ref']],
  [mutate(a=>{a.sources=Array.from({length:7},(_,i)=>({kind:'web_research',ref:'https://example.com/'+i,usedFor:'u',access:'full_text'}));}),['assessment.sources too_many']],
  [mutate(a=>{a.sources[0].usedFor='';}),['assessment.sources.usedFor empty']],
  [mutate(a=>{a.sources[0]={kind:'model_knowledge',ref:'something',usedFor:'u'};}),['assessment.sources.ref invalid_ref']],
  [mutate(a=>{a.conflicts=[a.conflicts[0],a.conflicts[0],a.conflicts[0]];}),['assessment.conflicts too_many']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,stance:'a'}];}),['assessment.conflicts.positions too_few']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,stance:'a'},{source:1,stance:'b'}];}),['assessment.conflicts.positions.author required']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'A',stance:'a'},{source:1,stance:'b'}];}),['assessment.conflicts.positions.author required']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'A',stance:'a'},{source:1,author:' a ',stance:'b'}];}),['assessment.conflicts.positions invalid_ref']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'',stance:'a'},{source:1,author:'B',stance:'b'}];}),['assessment.conflicts.positions.author empty']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'  ',stance:'a'},{source:1,author:'  ',stance:'b'}];}),['assessment.conflicts.positions.author empty','assessment.conflicts.positions.author empty']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'A',stance:'a'},{source:1,author:7,stance:'b'}];}),['assessment.conflicts.positions.author invalid_type']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'x'.repeat(81),stance:'a'},{source:1,author:'B',stance:'b'}];}),['assessment.conflicts.positions.author too_long']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'A',stance:'a'},{source:1,author:'B',stance:'b',extra:1}];}),['assessment.conflicts.positions.extra unknown_field']],
  [mutate(a=>{a.conflicts[0].positions=[{source:1,author:'A',stance:'a'},{source:1,author:'B',stance:'b'},{source:1,author:'a',stance:'c'}];}),['assessment.conflicts.positions invalid_ref']],
  [mutate(a=>{a.sources[2]={...a.sources[1]};}),['assessment.sources invalid_ref']],
  [mutate(a=>{a.conflicts[0].positions[0].source=9;}),['assessment.conflicts.positions.source out_of_range']],
  [mutate(a=>{a.conflicts[0].positions[0].source='1';}),['assessment.conflicts.positions.source invalid_type']],
  [mutate(a=>{a.conflicts[0].handling='averaged';}),['assessment.conflicts.handling invalid_enum']],
  [mutate(a=>{delete a.model;}),['assessment.model required']],
  [mutate(a=>{a.model={status:'unavailable',id:'x'};}),['assessment.model.id unknown_field']],
  [mutate(a=>{a.model={status:'reported'};}),['assessment.model.id required']],
  [mutate(a=>{a.model={status:'guessed'};}),['assessment.model.status invalid_enum']],
  [mutate(a=>{a.ratingBasis='x'.repeat(700);a.probability4PlusBasis='y'.repeat(400);a.uncertainties=['u'.repeat(220),'u'.repeat(220),'u'.repeat(220)];a.tasteSignals=Array.from({length:5},()=>({direction:'supports',signal:'s'.repeat(220),anchor:'a'.repeat(120)}));}),['assessment too_large']],
 ];
 for(const [a,expected] of cases){const got=await issues(a);assert.equal(JSON.stringify(got),JSON.stringify(expected),JSON.stringify(expected));assert.ok(!JSON.stringify(got).includes(SECRET));}
 // ADR 0143: one page source with two distinct authors is valid; legacy distinct-index positions stay valid
 for(const positions of [[{source:1,author:'Reviewer A',stance:'earned'},{source:1,author:'Reviewer B',stance:'weak'}],[{source:1,author:'A',stance:'x'},{source:1,author:'B',stance:'y'},{source:2,stance:'z'}],[{source:1,author:'A',stance:'x'},{source:2,stance:'y'}]]){const v=await verdict(mutate(a=>{a.conflicts[0].positions=positions;}));assert.equal(v.valid,true,JSON.stringify(v.assessment));}
 // unavailable model and a metadata-free film are explicit and valid; the cap is on serialized UTF-8 bytes, so multibyte text counts by bytes
 assert.equal((await verdict(mutate(a=>{a.model={status:'unavailable'};}))).valid,true);
 const wide=mutate(a=>{a.ratingBasis='ж'.repeat(700);a.probability4PlusBasis='ж'.repeat(400);a.uncertainties=['ж'.repeat(220),'ж'.repeat(220)];a.tasteSignals=[{direction:'supports',signal:'ж'.repeat(220)},{direction:'supports',signal:'ж'.repeat(220)}];a.sources=[];a.conflicts=[];a.research={status:'not_attempted'};});
 assert.ok(new TextEncoder().encode(JSON.stringify(wide)).length>3000);assert.equal(JSON.stringify(await issues(wide)),JSON.stringify(['assessment too_large']));
 // an assessment defect makes the candidate invalid, like a prediction defect; the prediction verdict is independent
 const bad=await verdict(mutate(a=>{a.extra=1;}));assert.equal(bad.valid,false);same(bad.prediction,{checked:true,issues:[]});
}

// 9. The published contract: enrichment_schema carries contract.assessment; the retired v5 submit route and tool are gone (ADR 0167).
{
 const schema=await call('enrichment_schema',{});const a=schema.data?.contract?.assessment||JSON.parse(schema.text).contract.assessment;
 assert.equal(a.version,1);assert.equal(a.required,false);assert.equal(a.maxSerializedBytes,3000);assert.ok(a.consistency.includes('attempted_found'));
 assert.ok((schema.data?.contract||JSON.parse(schema.text).contract).issueCodes.includes('unknown_field'));
 w.ctx.__a={name:'prediction_submit',args:{runId:'none',items:[]}};w.ctx.__env=w.env;
 assert.equal((await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).error,'Unknown tool');
}
// 10. The group limit: ten films with a full-size assessment exceed the 56 KiB request bound and are refused whole with nothing checked; the same films in two groups of five pass. Generation size and call size are independent.
{
 const LIMIT=56*1024,enc=x=>new TextEncoder().encode(JSON.stringify(x)).length;
 const full=()=>({assessmentVersion:1,ratingBasis:'r'.repeat(700),probability4PlusBasis:'p'.repeat(400),tasteSignals:Array.from({length:5},(_,i)=>({direction:'supports',signal:'s'.repeat(215)+i})),risks:[{risk:'k'.repeat(100),severity:'low'}],uncertainties:['u'.repeat(100)],research:{status:'not_attempted'},sources:[{kind:'model_knowledge',ref:'model_knowledge',usedFor:'u'.repeat(60)}],conflicts:[],model:{status:'reported',id:'synthetic-model'}});
 const bytes=enc(full());assert.ok(bytes<=3000&&bytes>2900,'the test assessment is near the cap: '+bytes);
 const fat=()=>({...w.fingerprint,strengths:Array.from({length:6},(_,i)=>'a'.repeat(400)+i),risks:Array.from({length:6},(_,i)=>'b'.repeat(400)+i)});
 const items=n=>Array.from({length:n},(_,i)=>({filmId:'g'+i,fingerprint:fat(),prediction:w.prediction,assessment:full()}));
 const ten=items(10),tenBytes=enc({items:ten});assert.ok(tenBytes>LIMIT,'ten films with assessments are over the bound: '+tenBytes);
 const refused=await call('prediction_batch_validate',{items:ten});assert.equal(refused.isError,true);assert.ok(/byte limit/.test(refused.text));
 const five=items(5),fiveBytes=enc({items:five});assert.ok(fiveBytes<LIMIT,'five fit: '+fiveBytes);
 const ok=await call('prediction_batch_validate',{items:five});assert.equal(ok.isError,false,ok.text.slice(0,200));assert.equal(ok.data.counts.valid,5);
 console.log('group bounds: assessment '+bytes+' B, ten films '+tenBytes+' B (refused), five films '+fiveBytes+' B (accepted)');
}

console.log('prediction-assessment: closed validation with every code, the published contract and the group bound passed (dry run and submit: tests/film-prediction-runtime-e2e-lib.mjs)');
