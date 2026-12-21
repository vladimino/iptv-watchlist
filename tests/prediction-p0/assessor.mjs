// AIR-810: the real confidence assessor of main, loaded the way tests/prediction-confidence.mjs loads it, plus fingerprint builders that the assessor accepts.
// The quality vector of ADR 0245 decision 9 step 4 is derived from the assessor's own result, never from a stored `confidenceAssessment`.
import fs from 'node:fs';
import vm from 'node:vm';
import {hashOf} from './det.mjs';

const source=fs.readFileSync(new URL('../../src/domain/prediction-confidence.js',import.meta.url),'utf8');
const ctx=vm.createContext({URL});
vm.runInContext(source+'\nglobalThis.A={assessPredictionConfidence,KEY_EXECUTION,EXECUTION_VOCABULARY,CONFIDENCE_MECHANICS,CONFIDENCE_ASSESSMENT_VERSION};',ctx);
const plain=value=>JSON.parse(JSON.stringify(value));

export const KEY_EXECUTION=plain(ctx.A.KEY_EXECUTION);
export const EXECUTION_VOCABULARY=plain(ctx.A.EXECUTION_VOCABULARY);
export const MECHANICS=plain(ctx.A.CONFIDENCE_MECHANICS);
export const assess=fingerprint=>plain(ctx.A.assessPredictionConfidence(fingerprint));

const STATUS_RANK={legacy:0,insufficient:1,evidenced:2},LEVEL_RANK={low:0,medium:1,high:2};
export const statusRank=status=>STATUS_RANK[status]??0;
export const levelRank=level=>LEVEL_RANK[level]??0;

// The component vector of a candidate: status, level, the two coverage components (applicable denominator with its supported count, and the count of supported asserted mechanics).
// A missing or unusable fingerprint is `legacy` with empty coverage (ADR 0245 decision 9 step 4).
export function vectorOf(fingerprint){
 const result=fingerprint?assess(fingerprint):{status:'legacy',level:'low',coverage:{}};
 const coverage=result.coverage||{};
 return {status:result.status,level:result.level,applicable:coverage.keyApplicable||0,supported:coverage.keySupported||0,mechanicsSupported:coverage.mechanicsSupported||0,reasonCodes:result.reasonCodes||[]};
}

const ITEM=(basis,confidence='high')=>basis==='web_research'?{basis,refs:['https://example.org/p0/'+hashOf('src').slice(0,8)],confidence}:basis==='model_knowledge'?{basis,refs:['model_knowledge'],confidence}:{basis:'metadata',refs:['metadata:synopsis'],confidence};
// A concrete value of a dimension: the first non-unknown, non-not_applicable entry of its vocabulary.
const concrete=key=>EXECUTION_VOCABULARY[key].find(value=>value!=='unknown'&&value!=='not_applicable');

// A schema-1 fingerprint the assessor can read.
//   supported:     how many key dimensions carry a concrete value with one accepted evidence item
//   unknown:       how many key dimensions are `unknown` (a gap that stays in the applicable denominator)
//   notApplicable: how many are `not_applicable` (excluded from the denominator)
//   basis:         the evidence basis of the items: 'web_research' (declared), 'model_knowledge' (declared), 'metadata' (cannot support an execution dimension)
//   mechanics:     asserted plot mechanics, each with one supporting item
export function fingerprintFixture({label='fp',supported=0,unknown=null,notApplicable=0,basis='web_research',confidence='high',mechanics=['heist'],evidence=true}={}){
 const gaps=unknown===null?KEY_EXECUTION.length-supported-notApplicable:unknown;
 if(supported+gaps+notApplicable!==KEY_EXECUTION.length)throw new Error('fingerprintFixture: counts must cover all '+KEY_EXECUTION.length+' key dimensions');
 const execution={},executionEvidence={};
 KEY_EXECUTION.forEach((key,at)=>{
  if(at<supported){execution[key]=concrete(key);executionEvidence[key]=[ITEM(basis,confidence)];}
  else if(at<supported+gaps)execution[key]='unknown';
  else execution[key]='not_applicable';
 });
 const plotMechanics=mechanics.slice(),mechanicEvidence=Object.fromEntries(plotMechanics.map(name=>[name,[ITEM(basis==='metadata'?'web_research':basis,confidence)]]));
 const body={fingerprintSchemaVersion:1,plotMechanics,execution,moodLabels:['dark'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:basis};
 if(evidence)body.evidence={plotMechanics:mechanicEvidence,execution:executionEvidence};
 body.fingerprintHash=hashOf('fingerprint:'+label);
 return body;
}

// A legacy fingerprint: no evidence map at all.
export const legacyFingerprint=(label='legacy')=>fingerprintFixture({label,supported:0,unknown:KEY_EXECUTION.length,evidence:false});
