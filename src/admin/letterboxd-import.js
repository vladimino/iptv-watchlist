// The one-press archive import (AIR-1078, ADR 0292 section 3): POST stores a job and starts its Workflow, GET reads the job. The browser credentials check of the retired confirmed apply
// (Access assertion, Origin, action header; ADR 0068 decision 2) is retained; a same-origin GET of a browser carries no Origin, so there a present one must match. The job and the
// closed state live in LetterboxdArchiveJob. No archive text is logged and every answer is no-store.
const LBI_PATH='/api/admin/letterboxd-archive/import';
const LBA_FORM_OVERHEAD=64*1024,LBA_NAME_MAX=255;
// One upload at a time per isolate. A slot older than the limit is taken over: a request the runtime dropped must not close the route.
const LBA_SLOT_MS=60000;
let LBA_ACTIVE_AT=0;
function lbaTrySlot(now){
 if(LBA_ACTIVE_AT&&now-LBA_ACTIVE_AT<LBA_SLOT_MS)return false;
 LBA_ACTIVE_AT=now;
 return true;
}
function lbaFreeSlot(token){if(LBA_ACTIVE_AT===token)LBA_ACTIVE_AT=0;}
async function lbaBody(request,max){
 if(!request.body)return new Uint8Array(0);
 const reader=request.body.getReader(),chunks=[];let total=0;
 for(;;){
  const {done,value}=await reader.read();
  if(done)break;
  total+=value.length;
  if(total>max){try{await reader.cancel();}catch{}return null;}
  chunks.push(value);
 }
 const out=new Uint8Array(total);let at=0;
 for(const chunk of chunks){out.set(chunk,at);at+=chunk.length;}
 return out;
}
function lbaRefuse(refusal,status,extra={}){return json({error:refusal,refusal,...extra},status);}
function lbaPrincipal(request,url){
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
 return {owner:typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='letterboxd_archive_apply'};
}
function lbaMultipartGate(request){
 const contentType=request.headers.get('Content-Type')||'';
 if(!/^multipart\/form-data;\s*boundary=/i.test(contentType))return adminError('unsupported_media_type',415);
 const maxBody=LetterboxdArchiveZip.ARCHIVE_LIMITS.maxArchiveBytes+LBA_FORM_OVERHEAD;
 const length=request.headers.get('Content-Length');
 if(length===null||!/^\d{1,12}$/.test(length))return adminError('length_required',411);
 if(Number(length)>maxBody)return adminError('archive_too_large',413);
 return null;
}
async function lbaImportRoute(request,env,url){
 const read=request.method==='GET';
 if(!read&&request.method!=='POST')return adminError('method_not_allowed',405);
 const origin=request.headers.get('Origin');
 const probe=read&&origin===null?new Request(request.url,{headers:{...Object.fromEntries(request.headers),Origin:url.origin}}):request;
 if(!lbaPrincipal(probe,url).owner)return lbaRefuse('access_denied',403);
 try{
  if(read)return json(await LetterboxdArchiveJob.readImportStatus(env));
  if(!LetterboxdArchiveJob.importEnabled(env))return json({error:'import_closed'},503);
  const refused=lbaMultipartGate(request);
  if(refused)return refused;
  const started=Date.now();
  if(!lbaTrySlot(started))return adminError('preview_busy',429);
  try{
   const limits=LetterboxdArchiveZip.ARCHIVE_LIMITS,maxBody=limits.maxArchiveBytes+LBA_FORM_OVERHEAD;
   const body=await lbaBody(request,maxBody);
   if(!body)return adminError('archive_too_large',413);
   let form;
   try{form=await new Response(body,{headers:{'Content-Type':request.headers.get('Content-Type')}}).formData();}catch{return adminError('invalid_form',400);}
   const entries=[...form],file=entries[0]?.[1];
   if(entries.length!==1||entries[0][0]!=='archive'||typeof file?.arrayBuffer!=='function'||!file.name||file.name.length>LBA_NAME_MAX)return adminError('invalid_form',400);
   if(file.size>limits.maxArchiveBytes)return adminError('archive_too_large',413);
   const out=await LetterboxdArchiveJob.startImport(env,{fileName:file.name,bytes:new Uint8Array(await file.arrayBuffer()),now:started});
   return json(out.body,out.status);
  }finally{lbaFreeSlot(started);}
 }catch(error){
  const refused=adminStorageRefusal(error);if(refused)return refused;
  return adminError(read?'import_status_failed':'import_failed',500);
 }
}
async function adminLetterboxdArchiveRoute(request,env,url){
 if(url.pathname===LBI_PATH)return lbaImportRoute(request,env,url);
 return adminError('not_found',404);
}
