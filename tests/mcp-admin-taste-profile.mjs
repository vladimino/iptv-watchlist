// AIR-1126: admin action taste_profile_publish on /mcp/site. Built production bundle, the signed Access JWT of the site audience. Preview writes nothing; run publishes through the same
// publisher as PUT /api/enrichment/profile; a lost reply, a repeat and a concurrent run publish once; a version that moved changes nothing.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt();
const bucket=new MemoryBucket();
const env={BUCKET:bucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const tool=async(name,args)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const {result}=await response.json();assert.ok(result);
 return {error:result.isError===true,data:result.structuredContent??null,text:result.content?.[0]?.text};
};
const action='taste_profile_publish';
const preview=args=>tool('admin_preview',{action,...args});
const confirm=(args,idempotencyKey)=>tool('admin_execute',{action,step:'confirm',idempotencyKey,...args});
const run=confirmation=>tool('admin_execute',{action,step:'run',confirmation});
let keys=0;const idem=()=>'mcp-profile-'+String(++keys).padStart(8,'0');
const image=()=>JSON.stringify([...bucket.objects].map(([key,value])=>[key,value.text]));
const unchanged=async work=>{const before=image(),result=await work();assert.equal(image(),before,'nothing may be written: '+JSON.stringify(result.data??result.text));return result;};
const refused=async(work,refusal)=>{const result=await unchanged(work);assert.equal(result.error,true,JSON.stringify(result));assert.equal(result.data?.refusal,refusal,JSON.stringify(result));return result;};
const ok=result=>{assert.equal(result.error,false,JSON.stringify(result));return result.data;};
const stored=key=>{const object=bucket.objects.get(key);return object?JSON.parse(object.text):null;};
const versions=()=>[...bucket.objects.keys()].filter(key=>key.startsWith('enrichment/profile/versions/')).length;
const events=()=>[...bucket.objects.keys()].filter(key=>key.includes('taste-profile-')).length;

const profile={ratingScale:'Half stars',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Rules matter',scifiAdventurePreferences:'Concept driven',actionPreferences:'Readable action',anchorFilms:[{title:'Example',rating:4.5,reason:'Clever'}],hardSkips:['Gross-out'],calibration:'Be calibrated'};
const first={profile,profileVersion:1};

// First version: preview writes nothing and states what it cannot know.
const seen=ok(await unchanged(()=>preview(first)));
assert.deepEqual([seen.dryRun,seen.currentVersion,seen.version,seen.recalculation.state],[true,0,1,'unknown']);
assert.ok(seen.changedFields.includes('pace'));
await refused(()=>preview({profile:{...profile,pace:''},profileVersion:1}),'invalid_profile');
await refused(()=>confirm({...first,expectedProfileVersion:3},idem()),'stale_version');
const firstKey=idem();
const issued=ok(await confirm({...first,expectedProfileVersion:0},firstKey));
assert.equal(versions(),0);
assert.deepEqual(ok(await unchanged(()=>confirm({...first,expectedProfileVersion:0},firstKey))).confirmation,issued.confirmation);
await refused(()=>confirm({...first,profileVersion:2,expectedProfileVersion:0},firstKey),'idempotency_conflict');
const applied=ok(await run(issued.confirmation));
assert.deepEqual([applied.outcome,applied.version,applied.readback.version],['applied',1,1]);
assert.deepEqual([versions(),events()],[1,1]);
// Lost reply: the same call publishes nothing again.
assert.equal(ok(await unchanged(()=>run(issued.confirmation))).outcome,'already_published');

// Second version: the change impact is the publisher's own contract.
const next={...profile,pace:'Slow is fine'};
await refused(()=>preview({profile:next,profileVersion:2}),'impact_missing');
await refused(()=>preview({profile:next,profileVersion:1}),'version_not_increasing');
const impact={impactSchemaVersion:1,from:{version:1,profileHash:seen.profileHash},scope:'global',changedFields:['pace'],selectors:[]};
const second={profile:next,profileVersion:2,changeImpact:impact};
assert.equal(ok(await unchanged(()=>preview(second))).scope,'global');
const a=ok(await confirm({...second,expectedProfileVersion:1},idem())).confirmation;
const b=ok(await confirm({...second,expectedProfileVersion:1},idem())).confirmation;
// Another publication of version 2 confirmed on the same base.
const other=ok(await confirm({...second,profile:{...profile,pace:'Fast only'},expectedProfileVersion:1},idem())).confirmation;
// Concurrent runs of the same publication.
const both=(await Promise.all([run(a),run(b)])).map(result=>ok(result).outcome).sort();
assert.ok(both.includes('applied')||both.includes('already_published'),String(both));
assert.ok(both.every(outcome=>['applied','already_published'].includes(outcome)),String(both));
assert.deepEqual([versions(),events(),stored('enrichment/profile/current.json').version],[2,2,2]);
// Version conflict: nothing changes.
await refused(()=>run(other),'stale_version');

// A lost reply after a later publication is still recognised from the lineage.
const current=stored('enrichment/profile/current.json');
const third={profile:{...next,pace:'Any'},profileVersion:3,changeImpact:{...impact,from:{version:2,profileHash:current.profileHash}}};
ok(await run(ok(await confirm({...third,expectedProfileVersion:2},idem())).confirmation));
assert.equal(ok(await unchanged(()=>run(a))).outcome,'already_published');
assert.equal(versions(),3);
console.log('mcp-admin-taste-profile: ok');
