// ADR 0245 Amendment 2: the one rule of a synopsis that only changed its language. Read-only; used by the material comparison (prediction-model-input), the selection planner and the P10 operator.
import {normalizeValue,valueDigest} from './film-metadata-provenance.js';

// Deterministic, from stored facts only. A text's language is the recorded tag when both sides of a pair carry one, else its majority script (Cyrillic or Latin). Walking the Film's synopsis history from the
// value the basis holds to the current one, the change is language-only when no two DIFFERENT values of the SAME language occur. Anything unproven (no history link, a script that cannot be told) is material.
// Limit: one step that switches the language and rewrites the story at once is language-only; no stored fact tells a translation from a rewrite.
export function textScript(text){
 const value=String(text??''),cyrillic=(value.match(/\p{Script=Cyrillic}/gu)||[]).length,latin=(value.match(/\p{Script=Latin}/gu)||[]).length;
 return cyrillic>latin?'cyrillic':latin>cyrillic?'latin':null;
}
const sameLanguage=(a,b)=>a.tag&&b.tag?a.tag===b.tag:a.script===b.script;
// rows: the Film's synopsis history rows, oldest first (old_value_text, old_language, new_language, new_value_digest). storedDigest: the basis digest. current: the current synopsis text.
export function synopsisLanguageOnly(rows,storedDigest,current){
 const read=row=>{try{const value=normalizeValue('synopsis',JSON.parse(row.old_value_text));return value===null?null:{digest:valueDigest(value),tag:row.old_language??null,script:textScript(value)};}catch{return null;}};
 const items=rows.map(read),start=items.findIndex(item=>item?.digest===storedDigest),now=normalizeValue('synopsis',current);
 if(start<0||now===null)return false;
 const chain=items.slice(start),digest=valueDigest(now),written=[...rows].reverse().find(row=>row.new_value_digest===digest);
 chain.push({digest,tag:written?.new_language??null,script:textScript(now)});
 if(digest===storedDigest||chain.some(item=>!item||!item.script))return false;
 return !chain.some((a,i)=>chain.slice(i+1).some(b=>a.digest!==b.digest&&sameLanguage(a,b)));
}
export const SYNOPSIS_CURRENT_SQL='SELECT film_id,synopsis FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
export const SYNOPSIS_HISTORY_SQL="SELECT film_id,old_value_text,old_language,new_language,new_value_digest FROM film_metadata_history WHERE film_id IN (SELECT value FROM json_each(?)) AND field='synopsis' AND reason<>'merge_discarded' ORDER BY film_id,at,id";
const CHUNK=100;
// The read-only residual of stored digests against current ones: items [{filmId,storedDigest,currentDigest}], one verdict each, false keeps the difference material.
// `query(sql,binds)` returns the rows; two statements per chunk of Films, so the caller counts and budgets them.
export async function synopsisLanguageOnlyMany(query,items){
 const films=[...new Set(items.map(item=>item.filmId))],current=new Map(),history=new Map();
 try{
  for(let at=0;at<films.length;at+=CHUNK){
   const bind=[JSON.stringify(films.slice(at,at+CHUNK))];
   for(const row of await query(SYNOPSIS_CURRENT_SQL,bind))current.set(row.film_id,row.synopsis);
   for(const row of await query(SYNOPSIS_HISTORY_SQL,bind)){if(!history.has(row.film_id))history.set(row.film_id,[]);history.get(row.film_id).push(row);}
  }
 }catch(error){if(/no such (table|column)/i.test(String(error?.cause?.message||error?.message||error)))return items.map(()=>false);throw error;}
 return items.map(({filmId,storedDigest,currentDigest})=>{
  const value=normalizeValue('synopsis',current.get(filmId));
  return value!==null&&valueDigest(value)===currentDigest&&synopsisLanguageOnly(history.get(filmId)||[],storedDigest,current.get(filmId));
 });
}
export async function synopsisDifferenceIsLanguageOnly(db,filmId,storedDigest,currentDigest){
 const query=async(sql,binds)=>{const result=await db.prepare(sql).bind(...binds).all();if(!result||result.success===false||!Array.isArray(result.results))throw new Error('read_incomplete');return result.results;};
 return (await synopsisLanguageOnlyMany(query,[{filmId,storedDigest,currentDigest}]))[0];
}
