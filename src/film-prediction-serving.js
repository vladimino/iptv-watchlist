// ADR 0245 decision 16 (node P11a, package W4): the persisted serving marker of migration 0109 and its consumers: the route answer of the Worker route seam
// (the P17e wiring) and the cutover provider of the film.id runner. Read-only; the only writer of the marker is the
// owner-gated cutover operator (retired after the cutover, AIR-892).
export class ServingMarkerError extends Error{constructor(code){super(code);this.name='ServingMarkerError';this.code=code;}}
export const SERVING_SQL='SELECT key_scheme, generation, new_commits FROM prediction_serving WHERE id=1';

// The marker table not installed (migration 0109 not applied) means the legacy authority serves: nothing could have flipped. Every other failure, and a missing row, throws: never a guess.
export async function readServing(db){
 let row;
 try{row=await db.prepare(SERVING_SQL).bind().first();}
 catch(error){
  if(/no such table: (main\.)?prediction_serving\b/.test(String(error?.message||error)))return {installed:false,keyScheme:'legacy',generation:0,newCommits:0};
  throw error;
 }
 if(!row||(row.key_scheme!=='legacy'&&row.key_scheme!=='film_id'))throw new ServingMarkerError('serving_marker_invalid');
 return {installed:true,keyScheme:row.key_scheme,generation:Number(row.generation),newCommits:Number(row.new_commits)};
}

// The runner seam. `open` needs film_id serving AND the legacy closure marker open (a fence after the flip closes the runner too). The guard travels in every write batch of the runner.
export function createServingCutover(db){
 return Object.freeze({
  async read(){
   const serving=await readServing(db);
   if(!serving.installed||serving.keyScheme!=='film_id')return {state:'closed',keyScheme:serving.keyScheme,generation:serving.generation};
   const control=await db.prepare('SELECT state FROM prediction_migration_control WHERE id=1').bind().first();
   return {state:control?.state==='open'?'open':'closed',keyScheme:'film_id',generation:serving.generation};
  },
  guard(generation){
   return {condition:"SELECT CASE WHEN EXISTS(SELECT 1 FROM prediction_serving WHERE id=1 AND key_scheme='film_id' AND generation=?) AND EXISTS(SELECT 1 FROM prediction_migration_control WHERE id=1 AND state='open') THEN 1 ELSE 0 END",binds:[generation]};
  },
 });
}
