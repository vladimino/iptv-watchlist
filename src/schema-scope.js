// AIR-930: the READ side of the scoped schema compatibility contract (the assertion side is `fenced.scopeConditions` in src/canonical-mutations.js, asserted in the same batches as the receipt reservation and the domain write). Operator tooling only: it is
// not imported by the Worker bundle. `readSchemaScope` captures the exact schema footprint of an operation's tables from the live database; `schemaScopeHolds` re-checks it with the SAME conditions the batches assert.
import {database,many,one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';

// Every table the historical_inferred_v1 claim path reads or writes (the Film, its external ids and redirects, the identity evidence and its veto/admission/retirement readers, the receipt, revision and authority fences, and the ratings documents behind the effect guard).
export const HISTORICAL_INFERRED_SCOPE_TABLES=Object.freeze([
 'canonical_receipt_baseline_seal','canonical_revision','canonical_write_receipt','film','film_alias','film_dimension','film_external_id','film_identity_evidence','film_lid_admission','film_localization_source','film_metadata','film_person_authority','film_person_baseline','film_person_cas',
 'film_rated_admission','film_redirect','owner_review_authority','owner_review_entry','ratings_document','ratings_domain_authority','schema_contract','tmdb_retirement_decision',
]);

// Identifier tokens of a SQL text, lower-cased, for dependency discovery: a small CONSERVATIVE lexer, not a SQL parser. It reads left to right so that a comment marker inside a quoted segment is never taken for a comment and a quote inside a comment never opens a
// segment. Quoted segments ('x', "x", `x`, [x]) contribute their inner tokens too (SQLite accepts a single-quoted identifier, so a string can name a table; over-approximating can only widen the scope). Comments (`--` to the end of the line, `/* */`) contribute
// nothing. Quoting, case and whitespace only separate tokens. An unterminated quoted segment or comment cannot be classified and throws (the caller refuses, it never drops the dependency).
// SQLite identifier characters: ASCII letters, digits, `_`, `$` and every non-ASCII character. Words are kept WHOLE. Case folding is ASCII-only, as in SQLite, so a non-ASCII name never collapses onto an ASCII one.
const IDENT_CHAR=/[A-Za-z0-9_$\u0080-\uffff]/,IDENT_BREAK=/[^a-z0-9_$\u0080-\uffff]+/;
export const asciiLower=text=>String(text).replace(/[A-Z]/g,c=>String.fromCharCode(c.charCodeAt(0)+32));
export function sqlTokens(sql){return new Set(sqlTokenList(sql));}
// The same scan in source order. A quoted segment yields its WHOLE lower-cased text first (a quoted identifier may hold any character, e.g. "zz-dep"), then its word parts.
export function sqlTokenList(sql){
 const text=String(sql??''),out=[];
 const add=(chunk,whole=false)=>{const low=asciiLower(chunk);if(whole&&low)out.push(low);for(const token of low.split(IDENT_BREAK))if(token)out.push(token);};
 let word='',i=0;
 const flush=()=>{if(word){add(word);word='';}};
 while(i<text.length){
  const c=text[i],d=text[i+1];
  if(c==='-'&&d==='-'){flush();const end=text.indexOf('\n',i);i=end<0?text.length:end+1;continue;}
  if(c==='/'&&d==='*'){flush();const end=text.indexOf('*/',i+2);if(end<0)throw new Error('scope_sql_unterminated_comment');i=end+2;continue;}
  if(c==="'"||c==='"'||c==='`'||c==='['){
   flush();const close=c==='['?']':c;let j=i+1,seg='';
   for(;;){
    if(j>=text.length)throw new Error('scope_sql_unterminated_quote');
    if(text[j]===close){if(close!==']'&&text[j+1]===close){seg+=close;j+=2;continue;}break;}
    seg+=text[j];j++;
   }
   add(seg,true);i=j+1;continue;
  }
  if(IDENT_CHAR.test(c))word+=c;else flush();
  i++;
 }
 flush();
 return out;
}
export const SCOPE_CLOSURE_ROUNDS=8;
// The scope tables CLOSED over their dependencies. A trigger on a scope table can write (and so fire the triggers of) any table its SQL names; a foreign key of a scope table reaches its parent. The scope grows until it is stable; a closure that does not settle or
// exceeds the bounds of the contract is a refusal (never a partial scope).
export async function readSchemaScope(env,tables=HISTORICAL_INFERRED_SCOPE_TABLES){
 const db=database(env);
 // Every table AND view of the database, by lower-cased name: a trigger can write through a view whose own triggers then fire.
 const known=new Map((await many(db,"SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",[])).map(row=>[asciiLower(row.name),row.name]));
 let list=[...tables].sort();
 if(list.some(name=>!known.has(name)))return {refused:'scope_table_missing'};
 let rows=[];
 for(let round=0;;round++){
  if(round>SCOPE_CLOSURE_ROUNDS)return {refused:'scope_closure_unsettled'};
  rows=await many(db,'SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE tbl_name IN (SELECT value FROM json_each(?)) ORDER BY type,name',[JSON.stringify(list)]);
  const inScope=new Set(list),next=new Set(list);
  for(const row of rows){
   if((row.type==='trigger'||row.type==='view')&&typeof row.sql!=='string')return {refused:'scope_trigger_unclassifiable'};
   if(row.type==='trigger'||row.type==='view'){
    let tokens;try{tokens=sqlTokens(row.sql);}catch{return {refused:'scope_trigger_unclassifiable'};}
    for(const token of tokens)if(known.has(token))next.add(known.get(token));
   }else if(row.type==='table'){
    // a foreign-key parent: the token after REFERENCES, read by the same lexer (no second comment-stripping path)
    let words;try{words=sqlTokenList(row.sql);}catch{return {refused:'scope_trigger_unclassifiable'};}
    for(let k=0;k<words.length-1;k++)if(words[k]==="references"&&known.has(words[k+1]))next.add(known.get(words[k+1]));
   }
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
