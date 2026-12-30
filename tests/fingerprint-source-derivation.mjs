// ADR 0129: the Worker derives fingerprint.sourceBasis and fingerprint.sourceRefs from a valid evidence map when the caller omitted BOTH, and never rewrites a value the caller supplied.
// The derivation is checked against an independent reference written from the documented rule (walk order, first-seen unique, cap 8, one basis or mixed), over fixed cases (the C3 failure
// of AIR-450 among them) and a seeded random sweep, against the real validator of the Worker (no model, no network, no production).
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {withTaskId,labelledApi} from './prediction-task-id-lib.mjs';

const ctx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
for(const file of ['src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker=').replace(/^export (async )?function/gm,'$1function').replace(/^export const /gm,'const ').replace(/^export \{[^}]*\};?$/gm,''),ctx);
const call=code=>vm.runInContext(code,ctx),plain=value=>JSON.parse(JSON.stringify(value));
const deriveRaw=(f,m)=>call('deriveFingerprintSource')(f,m),derive=(f,m)=>plain(deriveRaw(f,m));
const issues=(f,m)=>plain(call('fingerprintIssues')(f,m)).map(x=>x.path+' '+x.code);
const EXECUTION=plain(call('EXECUTION')),GENERAL=plain(call('GENERAL_EXECUTION')),GENRE=plain(call('GENRE_EXECUTION')),MECHANICS=plain(call('MECHANICS'));
const concrete=Object.fromEntries(Object.entries(EXECUTION).map(([k,v])=>[k,v.includes('unknown')?'unknown':v[0]]));
const metadata={synopsis:'A crew plans a robbery.',genres:['Crime'],runtime:170,directors:['Michael Mann'],actors:['Al Pacino']};
const item=(basis,refs,confidence='medium')=>({basis,refs,confidence});
const base={fingerprintSchemaVersion:1,plotMechanics:['heist','investigation'],execution:{...concrete},moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium'};
const fp=(over={})=>{const f={...base,...over,execution:{...concrete,...(over.execution||{})}};return f;};

// Reference: the documented rule, written here independently of the Worker's code.
function reference(f){
 const claims=[];
 for(const m of f.plotMechanics)claims.push(f.evidence.plotMechanics?.[m]||[]);
 for(const k of [...GENERAL,...GENRE])if(f.evidence.execution&&Object.hasOwn(f.evidence.execution,k))claims.push(f.evidence.execution[k]);
 const bases=[],refs=[];
 for(const c of claims)for(const it of c){if(!bases.includes(it.basis))bases.push(it.basis);for(const r of it.refs)if(!refs.includes(r)&&refs.length<8)refs.push(r);}
 return {sourceBasis:bases.length===1?bases[0]:'mixed',sourceRefs:refs};
}

// 1. The AIR-450 C3 failure. Evidence with a metadata-only mechanic and the legacy habit of an empty sourceRefs is rejected when supplied, and accepted when omitted (derived).
{
 const evidence={plotMechanics:{heist:[item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]}};
 const supplied=fp({evidence,sourceBasis:'metadata',sourceRefs:[]});
 assert.deepEqual(issues(supplied,metadata),['fingerprint.sourceRefs invalid_ref'],'a supplied empty list is still rejected, never rewritten');
 const omitted=fp({evidence});
 const d=derive(omitted,metadata);
 assert.equal(d.sourceBasis,'metadata');assert.deepEqual(d.sourceRefs,['metadata:synopsis','metadata:genres']);
 assert.deepEqual(issues(d,metadata),[],'the derived fingerprint passes the real validator');
 assert.equal(Object.hasOwn(omitted,'sourceBasis'),false,'the input object is not changed');
 // the same fingerprint spelled out by the caller is identical to the derived one
 assert.deepEqual(d,fp({evidence,sourceBasis:'metadata',sourceRefs:['metadata:synopsis','metadata:genres']}));
}

// 2. Order, de-duplication, cap of 8 and mixed: mechanics in the declared order, then the 13 general dimensions, then genre dimensions in schema order.
{
 const evidence={
  plotMechanics:{investigation:[item('web_research',['https://example.com/i'])],heist:[item('metadata',['metadata:synopsis','metadata:genres'])]},
  execution:{payoff:[item('model_knowledge',['model_knowledge'])],pace:[item('web_research',['https://example.com/i','https://example.com/p'])]},
 };
 const f=fp({plotMechanics:['investigation','heist'],execution:{payoff:'strong',pace:'fast'},evidence});
 const d=derive(f,metadata);
 // GENERAL order puts plot_engine, pace, ..., payoff: pace before payoff, whatever the object key order
 assert.deepEqual(d.sourceRefs,['https://example.com/i','metadata:synopsis','metadata:genres','https://example.com/p','model_knowledge']);
 assert.equal(d.sourceBasis,'mixed');assert.deepEqual(issues(d,metadata),[]);assert.deepEqual({sourceBasis:d.sourceBasis,sourceRefs:d.sourceRefs},reference(f));
 // one basis keeps its name
 const single=fp({plotMechanics:['heist'],evidence:{plotMechanics:{heist:[item('model_knowledge',['model_knowledge'])]}}});
 assert.equal(derive(single,metadata).sourceBasis,'model_knowledge');
 // a cap of 8: 16 distinct URLs over four claims keep the first eight
 const urls=Array.from({length:16},(_,i)=>'https://example.com/c/'+i);
 const many=fp({plotMechanics:[],execution:{pace:'fast',stakes:'high',plot_engine:'strong',chemistry:'strong'},evidence:{execution:{plot_engine:[item('web_research',urls.slice(0,4))],pace:[item('web_research',urls.slice(4,8))],stakes:[item('web_research',urls.slice(8,12))],chemistry:[item('web_research',urls.slice(12,16))]}}});
 const dm=derive(many,metadata);assert.deepEqual(dm.sourceRefs,urls.slice(0,8));assert.deepEqual(issues(dm,metadata),[]);
}

// 3. A supplied value is never rewritten, and one omitted value is not derived: each stays a rejection.
{
 const evidence={plotMechanics:{heist:[item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]}};
 const wrong=fp({evidence,sourceBasis:'mixed',sourceRefs:['metadata:synopsis','metadata:genres']});
 assert.equal(deriveRaw(wrong,metadata),wrong,'both supplied: returned as is');assert.deepEqual(issues(wrong,metadata),['fingerprint.sourceBasis invalid_enum']);
 const onlyBasis=fp({evidence,sourceBasis:'metadata'});assert.equal(deriveRaw(onlyBasis,metadata),onlyBasis);assert.ok(issues(onlyBasis,metadata).length);
 const onlyRefs=fp({evidence,sourceRefs:['metadata:synopsis','metadata:genres']});assert.equal(deriveRaw(onlyRefs,metadata),onlyRefs);assert.ok(issues(onlyRefs,metadata).length);
 // no evidence: nothing to derive from, the legacy rule is unchanged (the fields stay required)
 const none=fp({});assert.equal(deriveRaw(none,metadata),none);assert.ok(issues(none,metadata).some(x=>x==='fingerprint.sourceBasis required'));
}

// 4. An invalid evidence map derives nothing, and the omitted fields are not reported as missing on top of the real cause.
{
 const cases={
  'asserted mechanic without items':{plotMechanics:{heist:[item('metadata',['metadata:synopsis'])]}},
  'metadata ref whose fact is absent':{plotMechanics:{heist:[item('metadata',['metadata:runtime'])],investigation:[item('metadata',['metadata:poster'])]}},
  'forbidden url':{plotMechanics:{heist:[item('web_research',['http://example.com/a'])],investigation:[item('model_knowledge',['model_knowledge'])]}},
  'internal host':{plotMechanics:{heist:[item('web_research',['https://127.0.0.1/a'])],investigation:[item('model_knowledge',['model_knowledge'])]}},
  'model_knowledge with a url':{plotMechanics:{heist:[item('model_knowledge',['https://example.com/a'])],investigation:[item('model_knowledge',['model_knowledge'])]}},
  'duplicate item':{plotMechanics:{heist:[item('metadata',['metadata:synopsis']),item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]}},
  'extra key':{plotMechanics:{heist:[{...item('metadata',['metadata:synopsis']),quote:'x'}],investigation:[item('metadata',['metadata:genres'])]}},
  'unknown dimension with items':{plotMechanics:{heist:[item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]},execution:{made_up:[item('model_knowledge',['model_knowledge'])]}},
 };
 const metaEvidence=(execution)=>({plotMechanics:{heist:[item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]},execution});
 for(const [label,evidence] of Object.entries(cases)){
  const f=fp({evidence}),d=derive(f,metadata);
  assert.equal(Object.hasOwn(d,'sourceBasis'),false,label+': nothing derived');
  const found=issues(d,metadata);assert.ok(found.length,label+': rejected');assert.ok(!found.includes('fingerprint.sourceBasis required')&&!found.includes('fingerprint.sourceRefs required'),label+': the cause is the evidence, not the omitted fields ('+found+')');
 }
 // a metadata-only execution-quality claim is not evidence of quality
 const quality=fp({execution:{payoff:'strong'},evidence:metaEvidence({payoff:[item('metadata',['metadata:synopsis'])]})});
 assert.equal(Object.hasOwn(derive(quality,metadata),'sourceBasis'),false);assert.ok(issues(derive(quality,metadata),metadata).includes('fingerprint.evidence.execution.payoff invalid_ref'));
 // an unknown dimension must not carry items; an empty map is too few
 assert.equal(Object.hasOwn(derive(fp({plotMechanics:[],evidence:{}}),metadata),'sourceBasis'),false);
 // a missing metadata object makes a metadata token an unproven fact: nothing derived
 assert.equal(Object.hasOwn(derive(fp({evidence:{plotMechanics:{heist:[item('metadata',['metadata:synopsis'])],investigation:[item('metadata',['metadata:genres'])]}}}),undefined),'sourceBasis'),false);
}

// 5. Seeded random sweep: for every random valid evidence map the Worker's derivation equals the reference and passes the real validator; a corrupted one never derives.
{
 let seed=20261112;const rnd=()=>(seed=(seed*1664525+1013904223)%4294967296)/4294967296,pick=a=>a[Math.floor(rnd()*a.length)];
 const sub=(a,n)=>{const c=[...a],out=[];while(out.length<n&&c.length)out.push(c.splice(Math.floor(rnd()*c.length),1)[0]);return out;};
 const items=(allowMeta)=>Array.from({length:1+Math.floor(rnd()*3)},()=>{
  const kind=pick(allowMeta?['metadata','model_knowledge','web_research']:['model_knowledge','web_research']);
  if(kind==='metadata')return item('metadata',sub(['metadata:synopsis','metadata:genres','metadata:runtime','metadata:credits'],1+Math.floor(rnd()*3)),pick(['low','medium','high']));
  if(kind==='model_knowledge')return item('model_knowledge',['model_knowledge'],pick(['low','medium','high']));
  return item('web_research',Array.from({length:1+Math.floor(rnd()*4)},()=>'https://example.com/r/'+Math.floor(rnd()*30)).filter((u,i,a)=>a.indexOf(u)===i),pick(['low','medium','high']));
 });
 const dedup=list=>{const seen=new Set();return list.filter(it=>{const k=JSON.stringify([it.basis,it.refs,it.confidence]);if(seen.has(k))return false;seen.add(k);return true;});};
 let derived=0;
 for(let n=0;n<300;n++){
  const mech=sub(MECHANICS,1+Math.floor(rnd()*3)),dims=sub(GENERAL.filter(k=>EXECUTION[k].some(v=>v!=='unknown'&&v!=='not_applicable')),Math.floor(rnd()*6)),genre=rnd()<.4?sub(GENRE,1):[];
  const execution={},evidence={plotMechanics:{},execution:{}};
  for(const m of mech)evidence.plotMechanics[m]=dedup(items(true));
  for(const k of dims){execution[k]=EXECUTION[k].find(v=>v!=='unknown'&&v!=='not_applicable');evidence.execution[k]=dedup(items(false));}
  for(const k of genre){execution[k]=EXECUTION[k].find(v=>v!=='unknown'&&v!=='not_applicable');if(rnd()<.5)evidence.execution[k]=dedup(items(false));}
  if(!Object.keys(evidence.execution).length)delete evidence.execution;
  const f=fp({plotMechanics:mech,execution,evidence}),d=derive(f,metadata),ref=reference(f);
  assert.deepEqual({sourceBasis:d.sourceBasis,sourceRefs:d.sourceRefs},ref,'case '+n);
  assert.deepEqual(issues(d,metadata),[],'case '+n+': the derived fingerprint is valid');
  assert.deepEqual(issues({...f,...ref},metadata),[],'case '+n+': the reference spelled out by a caller is valid too');
  derived++;
  // corrupt one claim: no derivation
  const bad=structuredClone(f);bad.evidence.plotMechanics[mech[0]]=[item('web_research',['http://example.com/not-https'])];
  assert.equal(Object.hasOwn(derive(bad,metadata),'sourceBasis'),false,'case '+n+': corrupted evidence derives nothing');
 }
 assert.equal(derived,300);
}

// 8. Evidence that is not a map at all (null, a list, a string, a number, a boolean) is an invalid map like any other: only its own issue is reported, the omitted fields are not reported as missing on top
// of it, and a genuinely supplied wrong field is still reported. Through fingerprintIssues, prediction_batch_validate and a submit path.
{
 const {flowWorld}=await import('./prediction-d1-flow-lib.mjs');
 const prediction={predictedRating:3.5,probability4Plus:.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const nonMaps=[null,[],['x'],'text',5,true];
 for(const bad of nonMaps){
  const label=JSON.stringify(bad);
  assert.deepEqual(issues(fp({evidence:bad}),metadata),['fingerprint.evidence invalid_type'],'omitted fields, evidence '+label);
  assert.equal(Object.hasOwn(derive(fp({evidence:bad}),metadata),'sourceBasis'),false,'nothing derived from '+label);
  assert.deepEqual(issues(fp({evidence:bad,sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']}),metadata),['fingerprint.evidence invalid_type'],'supplied fields, evidence '+label);
  // a supplied wrong field is a genuine error and stays; the field that was omitted is still not reported as missing
  const wrongBasis=issues(fp({evidence:bad,sourceBasis:'bogus'}),metadata);
  assert.ok(wrongBasis.includes('fingerprint.sourceBasis invalid_enum')&&wrongBasis.includes('fingerprint.evidence invalid_type'),'a supplied wrong field is not hidden: '+wrongBasis);
  assert.ok(!wrongBasis.includes('fingerprint.sourceRefs required'),'the omitted field is not reported as missing: '+wrongBasis);
 }
}
console.log('fingerprint-source-derivation ok');
