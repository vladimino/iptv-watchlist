// Strict reads WITH parameters for a production operator: `createPublishedBinding` reads through `adapter.all`, which turns a response without a result array into [] and would let a malformed answer pass for an absent row. Every
// read here goes through the adapter's `allStrict`.
export const strictBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 const inner=binding.prepare(sql).bind(...params);
 return {...inner,async all(){return {results:await adapter.allStrict(sql,params)};},async first(){return (await adapter.allStrict(sql,params))[0]??null;}};
}})});
