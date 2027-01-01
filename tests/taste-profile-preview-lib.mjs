// AIR-1192: the publication preview on the built Worker at the film_id route: the counts over all current predictions, computed and not stored. Offline.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {sql} from './prediction-d1-flow-lib.mjs';

export async function tasteProfilePreviewCounts({file,env,worker,jwt,site}){
 const line=fs.readFileSync(new URL('./mcp-admin-taste-profile.mjs',import.meta.url),'utf8').split('\n').find(text=>text.startsWith('const profile={ratingScale'));
 const profile=JSON.parse(JSON.stringify(Function(line+';return profile')()));
 const siteEnv={...env,MCP_SITE_ACCESS_AUD:env.MCP_OPS_ACCESS_AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};
 const preview=async args=>{
  const waiting=[],response=await worker.fetch(new Request(site+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'admin_preview',arguments:{action:'taste_profile_publish',...args}}})}),siteEnv,{waitUntil:promise=>waiting.push(promise)});
  const body=await response.json();await Promise.allSettled(waiting);
  return body.result.structuredContent??JSON.parse(body.result.content[0].text);
 };
 const current=sql(file,'SELECT version, profile_hash AS hash FROM prediction_profile WHERE active=1')[0];
 const present=sql(file,"SELECT COUNT(*) AS n FROM film_prediction_pointer WHERE state='present'")[0].n;
 const snapshot=()=>JSON.stringify(sql(file,'SELECT (SELECT COUNT(*) FROM film_prediction_version) AS versions, (SELECT COUNT(*) FROM prediction_profile_record) AS records, (SELECT generation FROM prediction_domain_authority) AS generation'));
 const request=(scope,changedFields)=>({profileVersion:current.version+1,profile,changeImpact:{impactSchemaVersion:1,from:{version:current.version,profileHash:current.hash},scope,changedFields,selectors:[]}});
 const before=snapshot(),mismatch=await preview(request('global',[])),changed=mismatch.changedFields??mismatch.data?.changedFields;
 const answer=await preview(request('global',changed)),counts=answer.recalculation;
 assert.equal(counts?.state,'computed',JSON.stringify(answer));
 assert.equal(counts.predictions,present);
 assert.equal(counts.affected+counts.unaffected+counts.unknownFeatures+counts.alreadyStale,present,JSON.stringify(counts));
 assert.ok(counts.affected>0&&counts.unaffected===0,'a global change reaches every prediction that is current today: '+JSON.stringify(counts));
 assert.equal(snapshot(),before,'the preview stores nothing');
 // A selective declaration without its approval is counted as if approved, and says so.
 const stored=JSON.parse(await (await env.BUCKET.get('enrichment/profile/versions/'+current.version+'.json')).text()).profile;
 const asked=await preview({profileVersion:current.version+1,profile:{...stored,horrorPreferences:stored.horrorPreferences+' Also dread.'},changeImpact:{impactSchemaVersion:1,from:{version:current.version,profileHash:current.hash},scope:'selective',changedFields:['horrorPreferences'],selectors:[{kind:'genre',values:['horror']}]}}),reached=asked.recalculation;
 assert.equal(reached?.state,'computed',JSON.stringify(asked));
 assert.equal(reached.assumesApproval,true,JSON.stringify(asked));
 assert.equal(reached.affected+reached.unaffected+reached.unknownFeatures+reached.alreadyStale,present);
 assert.equal(snapshot(),before,'the preview stores nothing');
 console.log('selective: '+JSON.stringify(reached));
 console.log('taste profile preview counts: ok '+JSON.stringify(counts));
}
