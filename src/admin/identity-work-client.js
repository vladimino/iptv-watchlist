// Browser client of GET /api/admin/identity-work, behind the same Cloudflare Access session as the page. One GET per view and one more
// per "show more" with the cursor of the last page; there is no pin (ADR 0273). It stores nothing, sends no credential and has no write method.
// A `stale_cursor` is a stale list read: the page keeps what it shows and says so.
const IDENTITY_WORK_LIMIT=25;
function identityWorkParams(state,cursor){
 return {type:state.type||null,disposition:state.disposition||null,include:state.include&&!state.disposition?'resolved':null,q:state.q||null,limit:IDENTITY_WORK_LIMIT,cursor:cursor||null};
}
async function loadIdentityWork(state,cursor,options={}){
 const result=await adminCall('/identity-work',identityWorkParams(state,cursor),{fetch:options.fetch,signal:options.signal});
 if(result.error==='aborted')return {mode:'aborted',error:null};
 if(result.status===400&&result.error==='stale_cursor')return {mode:'stale',error:'stale_cursor'};
 if(!result.ok)return {mode:'error',error:result.error};
 const body=result.body||{};
 return {mode:'ready',error:null,snapshot:body.snapshot||null,rows:Array.isArray(body.rows)?body.rows:[],nextCursor:body.nextCursor||null,coverage:body.coverage||{}};
}
