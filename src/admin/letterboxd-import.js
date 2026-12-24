// The one-press archive import (AIR-1078, ADR 0292 section 3): POST stores a job and starts its Workflow, GET reads the job. The browser credentials check of the confirmed apply
// (Access assertion, Origin, action header; ADR 0068 decision 2) is retained; a same-origin GET of a browser carries no Origin, so there a present one must match. The job and the
// closed state live in LetterboxdArchiveJob. No archive text is logged and every answer is no-store.
const LBI_PATH='/api/admin/letterboxd-archive/import';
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
