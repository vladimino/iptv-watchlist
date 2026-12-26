// Set-wise delivery of independent reads: every read-only statement (or read-only batch) issued in the same turn of the event loop travels as ONE D1 batch, so work that runs concurrently per Film costs round
// trips by the depth of its read chain, not by the number of Films. It changes no statement, rule or result: each caller receives the rows of its own statements. Writes pass straight through.
// One instance belongs to one request (a Worker must not share I/O between requests); it caches nothing across turns.
const READ=/^\s*(SELECT|WITH)\b/i;
const WRITE_WORDS=/\b(INSERT\s+(OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;
const isRead=sql=>READ.test(sql)&&!WRITE_WORDS.test(sql);
export const COALESCED_BATCH_LIMIT=200;   // statements in one merged batch: an engineering size, a larger turn travels as several batches

export function coalescedReads(db){
 const own=new WeakMap();   // wrapper -> {statement, read, key}
 let queue=[],scheduled=false;
 // a group is what one caller sent: its statements stay together, so its failure semantics are those of its own call
 const enqueue=items=>new Promise((resolve,reject)=>{
  queue.push({items,resolve,reject});
  if(!scheduled){scheduled=true;setTimeout(flush,0);}
 });
 const alone=async group=>{
  try{group.resolve(group.items.length===1?[await group.items[0].statement.all()]:await db.batch(group.items.map(item=>item.statement)));}
  catch(error){group.reject(error);}
 };
 async function send(groups){
  if(groups.length===1)return alone(groups[0]);
  const unique=new Map();
  for(const group of groups)for(const item of group.items)if(!unique.has(item.key))unique.set(item.key,item);
  const list=[...unique.values()];
  let results;
  try{results=list.length===1?[await list[0].statement.all()]:await db.batch(list.map(item=>item.statement));}
  catch{await Promise.all(groups.map(alone));return;}   // one failing statement fails a whole batch: every caller is asked again on its own and gets its own answer
  const byKey=new Map(list.map((item,at)=>[item.key,results[at]]));
  // every caller gets its own row objects
  for(const group of groups)group.resolve(group.items.map(item=>{const out=byKey.get(item.key);return out&&Array.isArray(out.results)?{...out,results:out.results.map(row=>({...row}))}:out;}));
 }
 function flush(){
  const groups=queue;queue=[];scheduled=false;
  let chunk=[],size=0;
  for(const group of groups){
   if(chunk.length&&size+group.items.length>COALESCED_BATCH_LIMIT){send(chunk);chunk=[];size=0;}
   chunk.push(group);size+=group.items.length;
  }
  if(chunk.length)send(chunk);
 }
 const wrap=(statement,sql,params)=>{
  const read=isRead(sql),item={statement,key:JSON.stringify([sql,params])};
  const all=read?async()=>(await enqueue([item]))[0]:()=>statement.all();
  const wrapper={
   all,
   first:read?async column=>{const out=await all();if(!out||out.success===false||!Array.isArray(out.results))throw new Error('D1_ERROR: read incomplete');const row=out.results[0]??null;return column===undefined||row===null?row:row[column];}:(...args)=>statement.first(...args),
   run:()=>statement.run(),
  };
  own.set(wrapper,{...item,read});
  return wrapper;
 };
 return Object.freeze({
  prepare(sql){
   const prepared=db.prepare(sql);
   const base=wrap(prepared.bind(),sql,[]);
   base.bind=(...params)=>wrap(prepared.bind(...params),sql,params);
   return base;
  },
  batch(statements){
   const items=statements.map(statement=>own.get(statement));
   if(items.length&&items.every(item=>item?.read))return enqueue(items);
   return db.batch(statements.map((statement,at)=>items[at]?.statement??statement));
  },
 });
}
