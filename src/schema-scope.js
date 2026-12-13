// AIR-930: the READ side of the scoped schema compatibility contract (the assertion side is `fenced.scopeConditions` in src/canonical-mutations.js, asserted in the same batches as the receipt reservation and the domain write). Operator tooling only: it is
// not imported by the Worker bundle. `readSchemaScope` captures the exact schema footprint of an operation's tables from the live database; `schemaScopeHolds` re-checks it with the SAME conditions the batches assert.
import {database,many,one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';

// Every table the historical_inferred_v1 claim path reads or writes (the Film, its external ids and redirects, the identity evidence and its veto/admission/retirement readers, the receipt, revision and authority fences, and the ratings documents behind the effect guard).
export const HISTORICAL_INFERRED_SCOPE_TABLES=Object.freeze([
 'canonical_receipt_baseline_seal','canonical_revision','canonical_write_receipt','film','film_alias','film_dimension','film_external_id','film_identity_evidence','film_lid_admission','film_localization_source','film_metadata','film_person_authority','film_person_baseline','film_person_cas',
 'film_rated_admission','film_redirect','owner_review_authority','owner_review_entry','ratings_document','ratings_domain_authority','tmdb_retirement_decision',
]);

export async function readSchemaScope(env,tables=HISTORICAL_INFERRED_SCOPE_TABLES){
 const db=database(env),list=[...tables].sort();
 const rows=await many(db,'SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE tbl_name IN (SELECT value FROM json_each(?)) ORDER BY type,name',[JSON.stringify(list)]);
 const found=new Set(rows.filter(row=>row.type==='table').map(row=>row.tbl));
 if(list.some(name=>!found.has(name)))return {refused:'scope_table_missing'};
 const foreign=await one(db,'SELECT '+fenced.scopeForeignSql()+' AS n',fenced.scopeForeignParams(list));
 return {scope:fenced.schemaScopeOf({tables:list,objects:rows.map(row=>[row.type,row.name,row.tbl,row.sql??null]),foreignWrites:Number(foreign.n)})};
}
// The same conditions the writer batches assert, as plain reads. Never throws on a mismatch: {holds,failed} names the failing condition indices only.
export async function schemaScopeHolds(env,scope){
 const db=database(env),failedAt=[];
 let conditions;
 try{conditions=fenced.scopeConditions(fenced.schemaScopeOf(scope));}catch{return {holds:false,failed:['scope_invalid']};}
 for(let i=0;i<conditions.length;i++){
  const [sql,params]=conditions[i];
  let row;try{row=await one(db,'SELECT CASE WHEN '+sql+' THEN 1 ELSE 0 END AS ok',params);}catch{return {holds:false,failed:['scope_unreadable']};}
  if(Number(row?.ok)!==1)failedAt.push(i);
 }
 return {holds:failedAt.length===0,failed:failedAt};
}
