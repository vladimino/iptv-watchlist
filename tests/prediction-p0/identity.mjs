// AIR-810: identity, holder and lineage fixtures (ADR 0245 decisions 1, 2 and 9) and the fingerprint-generation ledger oracle (decision 2, row "Fingerprint generation").
//
// STATUS: the fixtures are data. `resolveKey`, `inventoryOf`, `recordsOf` and `parityOf` are test oracles written from the accepted text; P4 delivers the real reconciler and P2 the repository.
// The typed refusal names (`identity_unproven`, `identity_conflict`) are those that `src/prediction-identity-observation.js` returns today.
import {contentHash,hashOf} from './det.mjs';
import {candidate,reconcile} from './comparator.mjs';
import {fingerprintFixture} from './assessor.mjs';

// The Outbreak case: Film `film:tmdb:6950` with Letterboxd id `21io`. Both spellings appear in tests/prediction-work-key.mjs and tests/letterboxd-sync-bundle-open-authority.mjs.
export const OUTBREAK=Object.freeze({filmId:'film:tmdb:6950',tmdbId:'6950',letterboxdId:'21io',spellings:Object.freeze(['tmdb_6950','21io'])});

// The identity index a fixture resolves historical keys against. Predictions never creates a Film; it receives film.id from admission (AIR-775).
export const IDENTITY_INDEX=Object.freeze({
 tmdb_6950:{state:'proven',filmId:'film:tmdb:6950'},
 '21io':{state:'proven',filmId:'film:tmdb:6950'},
 tmdb_1100:{state:'proven',filmId:'film:tmdb:1100'},
 ab12:{state:'proven',filmId:'film:tmdb:1100'},
 cd34:{state:'proven',filmId:'film:tmdb:1100'},
 zz99:{state:'unresolved'},
 tmdb_5000:{state:'conflict',claims:['film:tmdb:5000','film:tmdb:5001']},
 tmdb_tv_1399:{state:'tv_key'},
 tmdb_777:{state:'retired',survivor:null},
 tmdb_123:{state:'retired',survivor:'film:tmdb:124'},
});

// One holder key -> one proven film.id or a typed fence. A fenced key is never reconciled, adopted or regenerated.
export function resolveKey(key,index=IDENTITY_INDEX){
 const entry=index[key];
 if(!entry||entry.state==='unresolved')return {filmId:null,fence:'identity_unproven'};
 if(entry.state==='conflict')return {filmId:null,fence:'identity_conflict'};
 if(entry.state==='tv_key')return {filmId:null,fence:'not_a_film'};
 if(entry.state==='retired')return entry.survivor?{filmId:entry.survivor,fence:null,via:'redirect'}:{filmId:null,fence:'retired_no_survivor'};
 return {filmId:entry.filmId,fence:null};
}

// ---- Versions and generations -------------------------------------------------------------------------------------------------------------------------------
// A prediction version: its id is the content hash of its body. `generations` are the fingerprint generation occurrences the holder keeps.
export const generation=({eventId,content,schema=1,prompt=1,produced='generated',generatedAt,invalidatedAt=null,basis='generated_with'})=>({eventId,contentHash:hashOf('content:'+content),schema,prompt,produced,generatedAt,invalidatedAt,basis});
export function version({outcome={predictedRating:3.5,probability4Plus:.45,confidence:'medium'},text='t0',boundGeneration,fingerprint=null,lineage=false}={}){
 const body={...outcome,text};
 return {versionId:contentHash(body),outcome,text,boundGeneration,fingerprint,lineage};
}
export const holder=(key,versions,generations=[])=>({key,versions,generations});

const sc=(id,adr,description,film,holders,expected)=>({id,adr,description,film,holders,expected});
const RICH=label=>fingerprintFixture({label,supported:10,unknown:1,notApplicable:2});
const GA=generation({eventId:'ev-a',content:'c1',generatedAt:'2026-10-01T10:00:00.000Z'});
const GB=generation({eventId:'ev-b',content:'c1',generatedAt:'2026-11-01T10:00:00.000Z'});
const GC=generation({eventId:'ev-c',content:'c2',generatedAt:'2026-11-20T10:00:00.000Z'});
// An older occurrence with another schema that was invalidated: its schema and invalidation are generation facts a valid hash must not conceal.
const GD=generation({eventId:'ev-d',content:'c3',schema:2,generatedAt:'2026-09-01T10:00:00.000Z',invalidatedAt:'2026-09-15T10:00:00.000Z'});

export const identityScenarios=[
 sc('outbreak_inverse_alias','§15 Outbreak-type and inverse alias','`tmdb_6950` and `21io` are two spellings of one proven Film. Each holds one version of equal outcome; reads by either key resolve to the one film.id.',OUTBREAK.filmId,
  [holder('tmdb_6950',[version({text:'tmdb spelling',boundGeneration:'ev-a',fingerprint:RICH('a')})],[GA]),holder('21io',[version({text:'lid spelling',boundGeneration:'ev-b',fingerprint:RICH('b')})],[GB])],
  {resolves:{tmdb_6950:OUTBREAK.filmId,'21io':OUTBREAK.filmId},oneFilm:true,predictionVersions:2,fingerprintGenerations:2,contentRows:1,
   reconcile:{outcome:'chosen',tieRule:'operational_tie',lineageReason:'reconciled_equivalent'}}),
 sc('three_holders_equivalent','§9 attribution first','Several holder spellings of one proven Film are not by themselves a conflict.',  'film:tmdb:1100',
  [holder('tmdb_1100',[version({text:'a',boundGeneration:'ev-a',fingerprint:RICH('a')})],[GA]),holder('ab12',[version({text:'b',boundGeneration:'ev-b',fingerprint:RICH('b')})],[GB]),holder('cd34',[version({text:'c',boundGeneration:'ev-c',fingerprint:RICH('c')})],[GC])],
  {resolves:{tmdb_1100:'film:tmdb:1100',ab12:'film:tmdb:1100',cd34:'film:tmdb:1100'},oneFilm:true,predictionVersions:3,fingerprintGenerations:3,contentRows:2,
   reconcile:{outcome:'chosen',tieRule:'operational_tie',lineageReason:'reconciled_equivalent'},conflictByAttributionAlone:false}),
 sc('different_hash_equal_outcome','§9 reconciliation reporting','Holders with different stored hashes are not proof of different content: equal outcome is equivalent, not C3a (the AIR-712 census counted hashes, not content).','film:tmdb:6950',
  [holder('tmdb_6950',[version({text:'one',boundGeneration:'ev-a',fingerprint:RICH('a')})],[GA]),holder('21io',[version({text:'two',boundGeneration:'ev-c',fingerprint:RICH('c')})],[GC])],
  {resolves:{tmdb_6950:OUTBREAK.filmId,'21io':OUTBREAK.filmId},oneFilm:true,predictionVersions:2,fingerprintGenerations:2,contentRows:2,differingHashes:true,
   reconcile:{outcome:'chosen',tieRule:'operational_tie',lineageReason:'reconciled_equivalent'}}),
 sc('unresolved_holder','§15 unproven or conflicting identity of a holder','The key resolves to nothing: fenced and reported, nothing adopted, nothing generated; AIR-775 owns the identity.',null,
  [holder('zz99',[version({text:'orphan',fingerprint:RICH('z')})])],
  {resolves:{zz99:null},fences:{zz99:'identity_unproven'},adopted:0,generated:0,predictionVersions:1,fingerprintGenerations:0}),
 sc('conflicting_identity_holder','§15 unproven or conflicting identity of a holder','Two conflicting claims on one key: fenced, never reconciled, never regenerated.',null,
  [holder('tmdb_5000',[version({text:'conflict',fingerprint:RICH('x')})])],
  {resolves:{tmdb_5000:null},fences:{tmdb_5000:'identity_conflict'},adopted:0,generated:0,predictionVersions:1,fingerprintGenerations:0}),
 sc('tv_key','§9 attribution first','A TV key is not a Film: fenced.',null,
  [holder('tmdb_tv_1399',[version({text:'tv'})])],
  {resolves:{tmdb_tv_1399:null},fences:{tmdb_tv_1399:'not_a_film'},adopted:0,generated:0,predictionVersions:1,fingerprintGenerations:0}),
 sc('retired_without_survivor','§9 attribution first','Retired Film with no survivor: fenced.',null,
  [holder('tmdb_777',[version({text:'retired'})])],
  {resolves:{tmdb_777:null},fences:{tmdb_777:'retired_no_survivor'},adopted:0,generated:0,predictionVersions:1,fingerprintGenerations:0}),
 sc('retired_with_survivor','§15 redirect, merge, retirement of a Film','A retired Film with a survivor: the holder resolves to the survivor by redirect and its versions are preserved.','film:tmdb:124',
  [holder('tmdb_123',[version({text:'moved',boundGeneration:'ev-a',fingerprint:RICH('m')})],[GA])],
  {resolves:{tmdb_123:'film:tmdb:124'},via:{tmdb_123:'redirect'},oneFilm:true,predictionVersions:1,fingerprintGenerations:1,contentRows:1,reconcile:{outcome:'chosen',tieRule:null}}),
 sc('multiple_generation_occurrences','§15 fingerprint identity: parity counts','One prediction version, four generation occurrences of three contents (two events of identical content, one invalidated occurrence of schema 2): parity counts occurrences and content rows separately and keeps schema and invalidation.',OUTBREAK.filmId,
  [holder('tmdb_6950',[version({text:'one',boundGeneration:'ev-b',fingerprint:RICH('a')})],[GA,GB,GC,GD])],
  {resolves:{tmdb_6950:OUTBREAK.filmId},oneFilm:true,predictionVersions:1,fingerprintGenerations:4,contentRows:3,reconcile:{outcome:'chosen',tieRule:null}}),
 sc('legacy_missing_provenance','§2 retention and parity key','A legacy fingerprint pointer without a stored prompt version is imported as one generation with prompt version 1 and produced=unknown, never a claim about how it was produced.',OUTBREAK.filmId,
  [holder('tmdb_6950',[version({text:'legacy',boundGeneration:'ev-legacy'})],[generation({eventId:'ev-legacy',content:'legacy',prompt:1,produced:'unknown',generatedAt:null,basis:'unknown_legacy'})])],
  {resolves:{tmdb_6950:OUTBREAK.filmId},oneFilm:true,predictionVersions:1,fingerprintGenerations:1,contentRows:1,legacyGeneration:{prompt:1,produced:'unknown',basis:'unknown_legacy',fabricated:false},reconcile:{outcome:'chosen',tieRule:null}}),
];

// ---- Version-level inventory and parity (decision 9) ---------------------------------------------------------------------------------------------------------
export function inventoryOf(scenario){
 const predictionVersions=[],fingerprintGenerations=[],content=new Set();
 for(const h of scenario.holders){
  for(const v of h.versions)predictionVersions.push({holder:h.key,ref:v.versionId});
  for(const g of h.generations){fingerprintGenerations.push({holder:h.key,ref:g.eventId,contentHash:g.contentHash});content.add(g.contentHash);}
 }
 return {predictionVersions,fingerprintGenerations,contentRows:content.size};
}

// Candidates of a scenario whose holders all resolve to the scenario film (a fenced holder is excluded before the comparator and never adopted).
export function candidatesOf(scenario,index=IDENTITY_INDEX){
 const out=[];
 for(const h of scenario.holders){
  const resolved=resolveKey(h.key,index);
  if(resolved.fence||resolved.filmId!==scenario.film)continue;
  h.versions.forEach((v,at)=>out.push(candidate({id:h.key+'#'+at,holderKey:h.key,outcome:v.outcome,text:v.text,fingerprint:v.fingerprint,generation:v.boundGeneration??undefined})));
 }
 return out;
}

// One record per historical version and per generation occurrence. Prediction versions take the comparator's classification; a generation occurrence is `bound` when the
// chosen pointer binds it, otherwise `lineage`. A fenced holder's versions are `fenced`. Nothing is renamed, merged or deleted. `ref` is the raw historical reference (the version id
// or the generation event id); `contentHash` is the normalized payload hash of a generation and is a different thing. Provenance fields are copied, never fabricated.
// The answer also carries the accounting of what was adopted and generated (a fenced Film adopts and generates nothing).
export function recordsOf(scenario,index=IDENTITY_INDEX){
 const result=reconcile(candidatesOf(scenario,index)),byId=new Map(result.records.map(r=>[r.id,r.reason])),records=[];
 for(const h of scenario.holders){
  const resolved=resolveKey(h.key,index),fenced=!!resolved.fence||resolved.filmId!==scenario.film;
  h.versions.forEach((v,at)=>records.push({kind:'prediction',holder:h.key,ref:v.versionId,classification:fenced?'fenced:'+(resolved.fence||'other_film'):byId.get(h.key+'#'+at)}));
  for(const g of h.generations)records.push({kind:'generation',holder:h.key,ref:g.eventId,contentHash:g.contentHash,schema:g.schema,prompt:g.prompt,produced:g.produced,basis:g.basis,generatedAt:g.generatedAt,invalidatedAt:g.invalidatedAt,
   classification:fenced?'fenced:'+(resolved.fence||'other_film'):(result.pointer&&result.pointer.fingerprintGeneration===g.eventId?'bound':'lineage')});
 }
 const inv=inventoryOf(scenario);
 return {result:{...result,pointer:result.pointer?{...result.pointer,filmId:scenario.film}:null},records,accounting:{predictionVersions:inv.predictionVersions.length,fingerprintGenerations:inv.fingerprintGenerations.length,contentRows:inv.contentRows},adopted:result.chosen?1:0,generated:0};
}

// The concrete binding a correct reconciliation must produce, derived from the FIXTURE alone (never from an adapter): the chosen version is the lowest canonical version id of the
// equal-outcome candidates (operational tie), the pointer binds the generation that version was originally bound to, and every inventory entry has exactly one disposition.
export function expectedBinding(scenario,index=IDENTITY_INDEX){
 const live=[];
 for(const h of scenario.holders){const r=resolveKey(h.key,index);if(!r.fence&&r.filmId===scenario.film)h.versions.forEach((v,at)=>live.push({id:h.key+'#'+at,holder:h.key,version:v}));}
 const dispositions={};
 if(!live.length){
  for(const h of scenario.holders){const r=resolveKey(h.key,index);const tag='fenced:'+(r.fence||'other_film');h.versions.forEach(v=>{dispositions['prediction|'+h.key+'|'+v.versionId]=tag;});h.generations.forEach(g=>{dispositions['generation|'+h.key+'|'+g.eventId]=tag;});}
  return {chosen:null,filmId:null,versionId:null,boundGeneration:null,dispositions,adopted:0,generated:0};
 }
 const chosen=[...live].sort((a,b)=>a.version.versionId<b.version.versionId?-1:a.version.versionId>b.version.versionId?1:a.holder<b.holder?-1:1)[0];
 const lineage=live.length>1?'reconciled_equivalent':'chosen';
 for(const h of scenario.holders){
  h.versions.forEach((v,at)=>{dispositions['prediction|'+h.key+'|'+v.versionId]=h.key+'#'+at===chosen.id?'chosen':lineage;});
  h.generations.forEach(g=>{dispositions['generation|'+h.key+'|'+g.eventId]=g.eventId===chosen.version.boundGeneration?'bound':'lineage';});
 }
 return {chosen:chosen.id,filmId:scenario.film,versionId:chosen.version.versionId,boundGeneration:chosen.version.boundGeneration,dispositions,adopted:1,generated:0};
}

// Parity by version and by generation occurrence, never by holder or content hash alone: every inventory entry has exactly one record and there is no extra record.
export function parityOf(scenario,records){
 const inv=inventoryOf(scenario),missing=[],duplicate=[],seen=new Map();
 for(const r of records){const key=r.kind+'|'+r.holder+'|'+r.ref;seen.set(key,(seen.get(key)||0)+1);}
 const expect=[...inv.predictionVersions.map(v=>'prediction|'+v.holder+'|'+v.ref),...inv.fingerprintGenerations.map(g=>'generation|'+g.holder+'|'+g.ref)];
 for(const key of expect){const n=seen.get(key)||0;if(n===0)missing.push(key);if(n>1)duplicate.push(key);}
 const extra=[...seen.keys()].filter(key=>!expect.includes(key));
 return {inventoried:expect.length,recorded:records.length,missing,duplicate,extra,accounted:!missing.length&&!duplicate.length&&!extra.length,contentRows:inv.contentRows,generationEvents:inv.fingerprintGenerations.length};
}

// ---- Fingerprint generation ledger (decision 2, §15 "Fingerprint identity") ----------------------------------------------------------------------------------
// A generation occurrence is keyed by the submit identity plus an explicit discriminator; content rows are deduplicated by hash. The oracle models the rows, not the repository.
export function newLedger(){return {events:new Map(),content:new Set(),order:[]};}
export function submitGeneration(ledger,{runId,filmId,inputDigest,discriminator='g1',content,schema=1,prompt=1,generatedAt,basis='basis-1'}){
 const eventId=[runId,filmId,inputDigest,discriminator].join('|');
 if(ledger.events.has(eventId))return {eventId,replay:true};
 const hash=hashOf('content:'+content);
 ledger.content.add(hash);
 ledger.events.set(eventId,{eventId,contentHash:hash,schema,prompt,generatedAt,basis,invalidatedAt:null});
 ledger.order.push(eventId);
 return {eventId,replay:false};
}
export function invalidateGeneration(ledger,eventId,at){const g=ledger.events.get(eventId);if(!g)throw new Error('unknown generation '+eventId);if(g.invalidatedAt===null)g.invalidatedAt=at;}
// The current usable fingerprint generation: the latest non-invalidated occurrence. An invalidated occurrence never becomes current again because its content equals a newer one.
export function currentGeneration(ledger){
 const usable=ledger.order.map(id=>ledger.events.get(id)).filter(g=>g.invalidatedAt===null);
 return usable.length?usable[usable.length-1]:null;
}
// Freshness compares content (ADR 0035 sections 2 and 4); a new generation of identical content leaves the prediction current; a different basis never bypasses material-input staleness.
export function predictionNeedsWork(prediction,ledger,{currentBasis}){
 const current=currentGeneration(ledger);
 if(!current)return {work:true,why:'fingerprint_missing_or_invalidated'};
 if(prediction.boundContentHash!==current.contentHash)return {work:true,why:'fingerprint_hash_changed'};
 if(currentBasis!==undefined&&prediction.inputBasis!==currentBasis)return {work:true,why:'material_input_changed'};
 return {work:false,why:null};
}
// ADR 0165: a recovery intent denies `fingerprintHash|generatedAt`. A new generation event carries a fresh generatedAt, so it satisfies the intent even with identical content.
export const recoveryTokenSatisfied=(denied,ledger)=>{const current=currentGeneration(ledger);return !!current&&!(current.contentHash===denied.contentHash&&current.generatedAt===denied.generatedAt);};

export const fingerprintIdentityCases=[
 {id:'submit_replay',description:'An exact submit replay reuses the event: no new occurrence, no new content row.',
  steps:[{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',generatedAt:'2026-12-01T10:00:00.000Z'}},{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',generatedAt:'2026-12-01T10:00:00.000Z'}}],
  expected:{events:1,contentRows:1,lastReplay:true}},
 {id:'regeneration_after_invalidation_identical_content',description:'An independent regeneration after an invalidation is a NEW event even when hash, schema, prompt and basis are identical; it becomes current and satisfies the ADR 0165 token; the invalidated occurrence stays as evidence.',
  steps:[{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',generatedAt:'2026-12-01T10:00:00.000Z'}},{op:'invalidate',at:0,when:'2026-12-02T10:00:00.000Z'},{op:'submit',args:{runId:'r2',filmId:'f',inputDigest:'d1',discriminator:'g2',content:'c1',generatedAt:'2026-12-03T10:00:00.000Z'}}],
  denied:{contentHash:hashOf('content:c1'),generatedAt:'2026-12-01T10:00:00.000Z'},
  expected:{events:2,contentRows:1,currentEvent:1,invalidatedKept:1,tokenSatisfied:true,predictionNeedsWork:false}},
 {id:'equal_content_alone_never_revives',description:'Equal content alone never makes an invalidated generation current again.',
  steps:[{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',generatedAt:'2026-12-01T10:00:00.000Z'}},{op:'invalidate',at:0,when:'2026-12-02T10:00:00.000Z'}],
  denied:{contentHash:hashOf('content:c1'),generatedAt:'2026-12-01T10:00:00.000Z'},
  expected:{events:1,contentRows:1,currentEvent:null,tokenSatisfied:false,predictionNeedsWork:true}},
 {id:'compatible_prompt_migration_identical_content',description:'A compatible prompt migration of identical content adds an event and leaves the prediction current: no unnecessary prediction.',
  steps:[{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',prompt:1,generatedAt:'2026-12-01T10:00:00.000Z'}},{op:'submit',args:{runId:'r2',filmId:'f',inputDigest:'d2',content:'c1',prompt:2,generatedAt:'2026-12-04T10:00:00.000Z'}}],
  expected:{events:2,contentRows:1,currentEvent:1,predictionNeedsWork:false}},
 {id:'changed_basis_never_bypasses_staleness',description:'A changed input basis never bypasses the prediction’s own material-input staleness, even when the content is identical.',
  steps:[{op:'submit',args:{runId:'r1',filmId:'f',inputDigest:'d1',content:'c1',generatedAt:'2026-12-01T10:00:00.000Z'}},{op:'submit',args:{runId:'r2',filmId:'f',inputDigest:'d3',content:'c1',basis:'basis-2',generatedAt:'2026-12-04T10:00:00.000Z'}}],
  currentBasis:'basis-2',
  expected:{events:2,contentRows:1,currentEvent:1,predictionNeedsWork:true,why:'material_input_changed'}},
];
export const PREDICTION_UNDER_TEST={boundContentHash:hashOf('content:c1'),inputBasis:'basis-1'};

export function runLedgerCase(testCase){
 const ledger=newLedger();let last=null;
 for(const step of testCase.steps){
  if(step.op==='submit')last=submitGeneration(ledger,step.args);
  else invalidateGeneration(ledger,ledger.order[step.at],step.when);
 }
 const current=currentGeneration(ledger),needs=predictionNeedsWork(PREDICTION_UNDER_TEST,ledger,{currentBasis:testCase.currentBasis??'basis-1'});
 return {events:ledger.events.size,contentRows:ledger.content.size,lastReplay:last?.replay??null,currentEvent:current?ledger.order.indexOf(current.eventId):null,
  invalidatedKept:[...ledger.events.values()].filter(g=>g.invalidatedAt!==null).length,
  tokenSatisfied:testCase.denied?recoveryTokenSatisfied(testCase.denied,ledger):undefined,predictionNeedsWork:needs.work,why:needs.why};
}
