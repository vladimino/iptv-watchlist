// What one request or one enrichment slice cost D1: one compact `d1_cost` line, so an overload burst can be attributed. Logging only: nothing here changes a statement, an answer or a result.
// The line holds counts, milliseconds and code labels (a statement family is `<verb>:<table>`), never SQL text, a literal, an id, a path segment or a message.
const FAMILY_CAP=40;
const NOT_A_TABLE=new Set(['json_each','json_tree','select','set']);
export function statementFamily(sql){
 if(typeof sql!=='string')return 'other';
 const bare=sql.replace(/'(?:[^']|'')*'/g,"''");
 const verb=/\b(insert|update|delete|replace)\b(?=\s+(?:or\s+\w+\s+)?(?:into\b|from\b|[a-z_]\w*\s+set\b))/i.exec(bare)?.[1]||'select';
 const tables=/\b(?:from|into|update|join)\s+([a-z_][a-z0-9_]{0,59})\b/gi;
 if(verb!=='select')tables.lastIndex=bare.toLowerCase().indexOf(verb.toLowerCase());
 for(let found;(found=tables.exec(bare));){const table=found[1].toLowerCase();if(!NOT_A_TABLE.has(table))return verb.toLowerCase()+':'+table;}
 return 'other';
}
// A fixed vocabulary for a failed D1 call. A probe of an absent table or column is an expected answer, not a D1 error: null.
export function d1ErrorClass(error){
 const text=String(error?.message??error??'')+' '+String(error?.cause?.message??'');
 if(/no such (table|column)/i.test(text))return null;
 if(/queued for too long|too many requests queued/i.test(text))return 'queued_too_long';
 if(/within a 10 second window/i.test(text))return 'window_limit';
 if(/\breset\b/i.test(text))return 'reset';
 return 'other';
}
export const newD1Cost=()=>({rowsRead:0,rowsWritten:0,durationMs:0,noMeta:0,families:new Map(),d1Error:null,overloadClass:null});
// The `meta` of one answered statement. `first()` and `raw()` answer no `meta`: such a statement is counted in `noMeta`, so a sum is never read as complete when it is not.
export function addD1Meta(counter,sql,result){
 try{
  const meta=result?.meta;
  if(!meta){counter.noMeta++;return;}
  const read=Number(meta.rows_read)||0,written=Number(meta.rows_written)||0;
  counter.rowsRead+=read;counter.rowsWritten+=written;counter.durationMs+=Number(meta.duration)||0;
  if(!(read+written))return;
  let family=statementFamily(sql);
  if(!counter.families.has(family)&&counter.families.size>=FAMILY_CAP)family='other';
  counter.families.set(family,(counter.families.get(family)||0)+read+written);
 }catch{/* sizes are best effort */}
}
export function addD1Failure(counter,error){
 try{
  const found=d1ErrorClass(error);
  if(/overloaded/i.test(String(error?.message)+' '+String(error?.cause?.message)))counter.overloadClass=found;
  // a named class is kept over a later unnamed failure
  if(found&&(found!=='other'||!counter.d1Error))counter.d1Error=found;
 }catch{/* a log field never changes the outcome */}
}
export function writeD1Cost(fields,startedAt,counter){
 try{
  let top=null,topRows=0;
  for(const [family,rows] of counter.families)if(rows>topRows){top=family;topRows=rows;}
  console.log(JSON.stringify({event:'d1_cost',...fields,startedAt,calls:counter.calls,durationMs:Math.round(counter.durationMs),rowsRead:counter.rowsRead,rowsWritten:counter.rowsWritten,top,topRows,noMeta:counter.noMeta,...(counter.failed?{failed:counter.failed}:{}),...(counter.d1Error?{d1Error:counter.d1Error}:{})}));
 }catch{/* logging never changes the outcome */}
}
// One line per run of `work`, written on a throw too. `outcome(result)` adds the closed-vocabulary end of a run that returned.
export async function withD1Cost(fields,counter,work,outcome){
 const startedAt=new Date().toISOString();
 let ended={threw:true};
 try{const result=await work();ended=outcome?outcome(result):{};return result;}
 finally{writeD1Cost({...fields,...ended},startedAt,counter);}
}
