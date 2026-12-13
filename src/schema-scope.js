// AIR-930: the READ side of the scoped schema compatibility contract (the assertion side is `fenced.scopeConditions` in src/canonical-mutations.js, asserted in the same batches as the receipt reservation and the domain write). Operator tooling only: it is
// not imported by the Worker bundle. `readSchemaScope` captures the exact schema footprint of an operation's tables from the live database; `schemaScopeHolds` re-checks it with the SAME conditions the batches assert.
import {database,many,one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';

// Every table the historical_inferred_v1 claim path reads or writes (the Film, its external ids and redirects, the identity evidence and its veto/admission/retirement readers, the receipt, revision and authority fences, and the ratings documents behind the effect guard).
export const HISTORICAL_INFERRED_SCOPE_TABLES=Object.freeze([
 'canonical_receipt_baseline_seal','canonical_revision','canonical_write_receipt','film','film_alias','film_dimension','film_external_id','film_identity_evidence','film_lid_admission','film_localization_source','film_metadata','film_person_authority','film_person_baseline','film_person_cas',
 'film_rated_admission','film_redirect','owner_review_authority','owner_review_entry','ratings_document','ratings_domain_authority','tmdb_retirement_decision',
]);

// Identifier tokens of a SQL text, lower-cased, for dependency discovery. Comments and string literals are removed (a name inside them is not a reference); quoting (`"x"`, backticks, `[x]`), whitespace and punctuation only separate tokens, so every spelling of a
// table reference yields the same token. Over-approximate on purpose: a token that merely equals a table name adds that table, which can only widen the scope, never hide a dependency.
export function sqlTokens(sql){
 const text=String(sql??'').replace(/\/\*[\s\S]*?\*\//g,' ').replace(/--[^\n]*/g,' ').replace(/'(?:[^']|'')*'/g,' ');
 return new Set(text.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean));
}
export const SCOPE_CLOSURE_ROUNDS=8;
// The scope tables CLOSED over their dependencies. A trigger on a scope table can write (and so fire the triggers of) any table its SQL names; a foreign key of a scope table reaches its parent. The scope grows until it is stable; a closure that does not settle or
// exceeds the bounds of the contract is a refusal (never a partial scope).
export async function readSchemaScope(env,tables=HISTORICAL_INFERRED_SCOPE_TABLES){
 const db=database(env);
 const known=new Set((await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",[])).map(row=>row.name));
 let list=[...tables].sort();
 if(list.some(name=>!known.has(name)))return {refused:'scope_table_missing'};
 let rows=[];
 for(let round=0;;round++){
  if(round>SCOPE_CLOSURE_ROUNDS)return {refused:'scope_closure_unsettled'};
  rows=await many(db,'SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE tbl_name IN (SELECT value FROM json_each(?)) ORDER BY type,name',[JSON.stringify(list)]);
  const inScope=new Set(list),next=new Set(list);
  for(const row of rows){
   if(row.type==='trigger'&&typeof row.sql!=='string')return {refused:'scope_trigger_unclassifiable'};
   if(row.type==='trigger'){for(const token of sqlTokens(row.sql))if(known.has(token))next.add(token);}
   else if(row.type==='table'){for(const match of String(row.sql??'').matchAll(/references\s+(?:["`\[]\s*)?([A-Za-z0-9_]+)/gi))if(known.has(match[1].toLowerCase()))next.add(match[1].toLowerCase());}
  }
  if(next.size===inScope.size)break;
  list=[...next].sort();
 }
 try{return {scope:fenced.schemaScopeOf({tables:list,objects:rows.map(row=>[row.type,row.name,row.tbl,row.sql??null])})};}catch{return {refused:'scope_out_of_bounds'};}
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
