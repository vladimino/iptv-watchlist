// AIR-891 (ADR 0245 nodes P6 and P11): the DORMANT model-facing view of a stored film.id run manifest. Nothing in the Worker or the scripts imports it.
//
// The stored manifest is the runner's PIN (expected pointer, material basis, reuse occurrence, selection facts). The model needs none of those and lacks three things the pin does not carry: the profile body, the
// schema contract and, for a reused film, the stored fingerprint. All three are immutable versions, so the view is computed on every read and nothing is stored for it.
//
// Delivery is envelope plus addressed parts (ADR 0205), never one whole answer: a tool result grows with one film, not with the run, so the view has no total size ceiling and nothing to refuse after the run exists.
// A film part is what the legacy manifest sends for the same film ({filmId,plan,modelMetadata,fingerprint?}, absent keys instead of nulls) plus `inputDigest`, which the submit must echo.
export const PARTS=Object.freeze(['envelope','profile','contract','film']);

const encoder=new TextEncoder();
export const bytesOfPart=part=>encoder.encode(JSON.stringify(part)).length;
const isObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const compact=value=>Array.isArray(value)?value.map(compact):isObject(value)?Object.fromEntries(Object.entries(value).filter(([,v])=>v!==null&&v!==undefined).map(([k,v])=>[k,compact(v)])):value;
const refuse=(refusal,detail)=>({ok:false,refusal,detail:detail??null});
const planOf=entry=>entry.fingerprintMode==='reuse'?'prediction_only':'fingerprint_and_prediction';

// The stored fingerprint of exactly the pinned occurrence; its separate evidence is authoritative over inline content evidence (the P17b contract the runner also applies). Null: not provable, never regenerated here.
function storedFingerprint(generation,reuse){
 if(generation?.state!=='present'||generation.invalidated!==false||generation.row?.fingerprint_hash!==reuse.hash||generation.row?.schema_version!==reuse.schema)return null;
 try{
  const features=JSON.parse(generation.content.features_json);
  if(!isObject(features))return null;
  const evidence=generation.row.evidence_json?{evidence:JSON.parse(generation.row.evidence_json)}:{};
  return compact({...features,...evidence,fingerprintHash:reuse.hash,fingerprintSchemaVersion:reuse.schema});
 }catch{return null;}
}

// `readProfile(version)` and `readGeneration(filmId,eventId)` are the typed repository reads; `contract` is the schema contract block of the current code (the legacy manifest's `contract`).
export function createModelView({readProfile,readGeneration,contract}){
 if(typeof readProfile!=='function'||typeof readGeneration!=='function'||!isObject(contract))throw new TypeError('model_view_inputs_required');
 const envelope=manifest=>({kind:'envelope',status:'running',runId:manifest.runId,manifestHash:manifest.manifestHash,lease:{epoch:manifest.lease?.epoch??null},manifestSize:manifest.size,filmsSelected:manifest.films.length,
  ...(manifest.transferable?.length?{transferable:manifest.transferable}:{}),
  parts:[{kind:'profile'},{kind:'contract'},...manifest.films.map(entry=>({kind:'film',filmId:entry.filmId}))]});

 async function part(manifest,name,filmId){
  if(!isObject(manifest)||!Array.isArray(manifest.films))return refuse('run_not_found','manifest');
  const head={runId:manifest.runId,manifestHash:manifest.manifestHash};
  if(name==='envelope')return {ok:true,part:envelope(manifest)};
  if(name==='profile'){
   const stored=await readProfile(manifest.profile.version);
   if(stored?.state!=='present'||stored.profileHash!==manifest.profile.hash)return refuse('input_unavailable','profile');
   let body;try{body=JSON.parse(stored.body);}catch{return refuse('input_unavailable','profile_body');}
   return {ok:true,part:{kind:'profile',...head,profile:{version:manifest.profile.version,hash:manifest.profile.hash,lineage:Array.isArray(stored.lineage)?stored.lineage:[],body}}};
  }
  if(name==='contract'){
   for(const key of ['fingerprintSchemaVersion','fingerprintPromptVersion','predictionPromptVersion'])if(contract[key]!==manifest.contract[key])return refuse('stale_input',key);
   return {ok:true,part:{kind:'contract',...head,contract}};
  }
  if(name!=='film')return refuse('invalid_input','part');
  const entry=manifest.films.find(film=>film.filmId===filmId);
  if(!entry)return refuse('not_in_manifest',String(filmId));
  const film={filmId:entry.filmId,inputDigest:entry.inputDigest,plan:planOf(entry),modelMetadata:compact(entry.modelMetadata)};
  if(entry.fingerprintMode==='reuse'){
   const fingerprint=storedFingerprint(await readGeneration(entry.filmId,entry.reuse.eventId),entry.reuse);
   if(!fingerprint)return refuse('input_unavailable','fingerprint');
   film.fingerprint=fingerprint;
  }
  return {ok:true,part:{kind:'film',...head,film}};
 }
 return {part};
}
