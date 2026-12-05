// AIR-772 stage 2, slice 1 (ADR 0238 2.5 result reporting and 2.7 first cause). Fixture: canonical-producer-budget-lib.mjs.
import assert from 'node:assert/strict';
import * as Chain from '../src/canonical-producer-chain.js';
import {CHAIN_CREATE_ATTEMPTS} from '../src/canonical-producer-fence.js';
import {AT,P,rows,producerWorld} from './canonical-producer-budget-lib.mjs';
const {runProducerWorkflow}=await import('../src/canonical-producer-workflow.js');
const {diagnoseFailure}=await import('../src/canonical-producer-driver.js');
const quiet=async fn=>{const log=console.log;const lines=[];console.log=line=>lines.push(String(line));try{return {value:await fn(),lines};}finally{console.log=log;}};
const parsed=lines=>lines.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(Boolean);

// 1. An unverified create is never reported as a handoff, and this slice adds no retry series: exactly the existing bounded create attempts, one log line, the chain stays pending at
// the successor epoch for the lease and the hourly takeover.
{
 const world=producerWorld();
 world.env.PRODUCER_WORKFLOW.create=async({id,params})=>{world.created.push({id,params});throw new Error('platform_unavailable');};
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const {value,lines}=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},undefined,{hold:false,limitCalls:1900}));
 assert.equal(value.state,'handoff_unverified',JSON.stringify(value));
 assert.equal(world.created.length,CHAIN_CREATE_ATTEMPTS,'no outer retry series: only the existing bounded create attempts');
 assert.equal(new Set(world.created.map(item=>item.id)).size,1);
 assert.deepEqual(rows(world.file,'SELECT owner_state,owner_epoch FROM canonical_producer_chain')[0],{owner_state:'pending',owner_epoch:2});
 assert.equal(parsed(lines).filter(l=>l.event==='canonical_producer_handoff_unverified').length,1);
}

// 2. A create that is accepted reports `handoff` as before.
{
 const world=producerWorld();
 const launched=await Chain.launchChain(world.env,{programmeRunId:P,generation:10,at:AT,nowMs:Date.parse(AT)});
 const {value}=await quiet(()=>runProducerWorkflow(world.env,{programmeRunId:P,epoch:launched.epoch},undefined,{hold:false,limitCalls:1900}));
 assert.equal(value.state,'handoff');assert.equal(world.created.length,1);
}

// 3. First cause at the driver classification boundary, through the real pass whose errors the driver maps (it never throws): one allowlisted line, mapping unchanged.
{
 const world=producerWorld();
 const boom=Object.assign(new Error('D1_ERROR: secret SELECT film:tmdb:1'),{name:'Error',code:'producer_transport'});
 const env={...world.env,DB:{prepare(){throw boom;},batch(){throw boom;}}};
 const {runEpgProducerPass}=await import('../src/canonical-producer-driver.js');
 const {value,lines}=await quiet(()=>runEpgProducerPass(env,{runId:'epg:run-p:10',sourceGeneration:'run-p:10',at:AT,films:[],departed:[],persons:[],credits:[],personRows:[],sliceSize:5,maxSlicesPerRun:2,sliceDeadlineMs:100000,prerequisites:async()=>({})}));
 assert.equal(value.state,'error');assert.equal(value.code,'film_person_unavailable','the unclassified mapping of main is unchanged');
 const causes=parsed(lines).filter(l=>l.event==='canonical_producer_failure_cause');
 assert.equal(causes.length,1,'one cause line, no duplicate: '+lines.join('|').slice(0,300));
 assert.ok(Object.keys(causes[0]).every(k=>['event','phase','name','d1','kind','passNo','mapped'].includes(k)));assert.equal(causes[0].mapped,value.code);assert.equal(causes[0].phase,'plan');
 assert.ok(!lines.join('').includes('secret')&&!lines.join('').includes('film:tmdb'));
}

// 4. The allowlist: adversarial error fields never reach the line.
{
 const {lines}=await quiet(async()=>{
  diagnoseFailure({name:'Bearer secret-token\nforged',code:'secret_token_abc123',message:'SELECT * FROM film WHERE id=film:tmdb:1 D1_ERROR: boom'},{phase:'bogus',kind:'film:tmdb:1',passNo:'7'});
  diagnoseFailure({name:'TypeError',code:'producer_transport',message:'x'.repeat(5000)},{phase:'slice',kind:'film_facts',passNo:3});
 });
 const [bad,good]=parsed(lines);
 assert.deepEqual(Object.keys(bad).sort(),['d1','event','mapped','name','phase'].sort());
 assert.ok(!lines[0].includes('secret_token_abc123'),'a raw lower-case code is never copied');
 assert.equal(bad.name,'other');assert.equal(bad.phase,'pass');assert.equal(bad.d1,'D1_ERROR');
 assert.ok(!lines[0].includes('secret')&&!lines[0].includes('film:tmdb')&&!lines[0].includes('SELECT'));
 assert.deepEqual({name:good.name,kind:good.kind,passNo:good.passNo,phase:good.phase,code:good.code},{name:'TypeError',kind:'film_facts',passNo:3,phase:'slice',code:undefined});
 assert.ok(lines[1].length<400);
}
console.log('canonical-producer-attempt-prevention: verified handoff reporting without a new retry series and the allowlisted first-cause line passed');
