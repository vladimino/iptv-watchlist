// AIR-1289 / AIR-1260: the bound of one owner call that takes several pieces of work (the «Лимб» answer packet and the Collections import).
// The weights are D1 queries a caller charges before each piece; the first piece is always taken, so a call never ends without progress.
export function callBudget({queries,ms,started=Date.now()}){
 let spent=0;
 return {take(cost){
  if(spent&&(spent+cost>queries||Date.now()-started>=ms))return false;
  spent+=cost;
  return true;
 }};
}
