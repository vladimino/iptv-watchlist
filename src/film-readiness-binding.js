// AIR-648 / ADR 0218 stage 5: the TRUSTED prediction reader of the Film readiness, bound to the prediction domain's own rule. DORMANT: scoped into the Worker bundle, called by nothing until the owner-approved activation.
// It adds no algorithm. `registryToken()` is the digest of the code registry of the fingerprint transitions, and `verdictOf()` is the prediction domain's compatibility verdict (ADR-0031 profile rule, ADR-0035
// fingerprint and prompt transitions) for ONE stored prediction, judged against the profile the evidence reader captured: both come from `src/enrichment.js` (fingerprintRegistryDigests, predictionVerdictRule), the
// same composition the queue's freshness uses. It reads no storage and the recovery overlay (owner-confirmed denials of an exact stored version, which cost D1 statements) is NOT part of readiness.
//
// The two dependencies are injected so the module is exercised offline; `workerPredictionReader()` wires the Worker's own functions and resolves them when it is CALLED (they are names of the Worker scope, not
// imports), so importing this module offline is inert. The registry digest is computed once per isolate and is fixed for its lifetime: a single request never switches isolate between its two captures, so the
// evidence reader's comparison of the registry token guards against drift of this binding, not against a deploy.

// The stored rows the evidence reader captured, in the shapes the domain rule reads (src/domain/prediction-compatibility.js, fingerprint-compatibility.js).
export const predictionRecord=pointer=>({tasteProfileVersion:pointer.taste_profile_version,tasteProfileHash:pointer.taste_profile_hash,fingerprintHash:pointer.fingerprint_hash,fingerprintSchemaVersion:pointer.fingerprint_schema_version,predictionPromptVersion:pointer.prediction_prompt_version});
// The D1 columns are the authority for the hash, the versions and the invalidation; `features_json` supplies only the features the selectors read (plotMechanics, execution), exactly as the queue's own record does.
export const fingerprintRecord=fingerprint=>{
 const features=fingerprint.features!==null&&typeof fingerprint.features==='object'&&!Array.isArray(fingerprint.features)?fingerprint.features:{};
 return {fingerprintHash:fingerprint.fingerprint_hash,fingerprintSchemaVersion:fingerprint.schema_version,fingerprintPromptVersion:fingerprint.prompt_version,invalidatedAt:fingerprint.invalidated_at,
  plotMechanics:Array.isArray(features.plotMechanics)?features.plotMechanics:undefined,
  execution:features.execution!==null&&typeof features.execution==='object'&&!Array.isArray(features.execution)?features.execution:undefined};
};

export function createPredictionReader({registryDigests,verdictRule}){
 if(typeof registryDigests!=='function'||typeof verdictRule!=='function')throw new Error('prediction_reader_unbound');
 // The rule is composed once per captured profile (its lineage digests are hashed once), however many pointers are judged against it.
 const rules=new WeakMap();
 const ruleFor=profile=>{
  if(profile===null||typeof profile!=='object')return Promise.resolve(verdictRule(profile));
  if(!rules.has(profile))rules.set(profile,Promise.resolve(verdictRule(profile)));
  return rules.get(profile);
 };
 return {
  async registryToken(){return (await registryDigests()).registry;},
  async verdictOf({pointer,fingerprint,genres,profile}){
   const rule=await ruleFor(profile);
   return rule.verdict(predictionRecord(pointer),fingerprintRecord(fingerprint),genres??null);
  },
 };
}

// The Worker's own binding: the names below belong to src/enrichment.js in the bundle and are looked up at call time.
export function workerPredictionReader(){
 return createPredictionReader({registryDigests:()=>fingerprintRegistryDigests(),verdictRule:profile=>predictionVerdictRule(profile)});
}
