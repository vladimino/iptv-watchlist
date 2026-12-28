// Browser client of the observation reads and owner identity writes the Limb page uses, behind the same Cloudflare Access session
// as the page. It stores nothing and sends no credential. This file never repeats a POST.
// The discovery recovery assessment of one observation: the same pin rule as above.
async function loadDiscoveryRecovery(key,options={}){
 const common={fetch:options.fetch,signal:options.signal};
 const result=await adminCall('/discovery-recovery',{key},{...common,pin:options.pin||null});
 if(result.error==='aborted')return {mode:'aborted'};
 if(result.status===409&&options.pin){
  const fresh=await adminCall('/discovery-recovery',{key},common);
  if(fresh.error==='aborted')return {mode:'aborted'};
  return fresh.ok?{mode:'ready',changed:true,answer:fresh.body}:{mode:'error',error:fresh.error};
 }
 if(!result.ok)return {mode:'error',error:result.error};
 return {mode:'ready',changed:false,answer:result.body};
}
function discoveryIdempotencyKey(){
 const bytes=crypto.getRandomValues(new Uint8Array(18));
 return Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
}
// The owner correction of one observation's identity, under its own action header.
async function discoveryIdentityPost(path,body,options={}){
 const fetchImpl=options.fetch||globalThis.fetch;
 let response;
 try{response=await fetchImpl(ADMIN_API+'/discovery-recovery/'+path,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'discovery_identity_correct'},credentials:'same-origin',body:JSON.stringify(body)});}
 catch{return {ok:false,status:0,error:'network',body:null};}
 let parsed=null;
 try{parsed=await response.json();}catch{parsed=null;}
 if(!response.ok)return {ok:false,status:response.status,error:parsed&&typeof parsed.refusal==='string'?parsed.refusal:parsed&&typeof parsed.error==='string'?parsed.error:'http_'+response.status,body:parsed};
 return {ok:true,status:response.status,error:null,body:parsed};
}
async function confirmDiscoveryIdentity(body,options={}){
 return await discoveryIdentityPost('identity-confirm',{...body,idempotencyKey:options.idempotencyKey||discoveryIdempotencyKey(),accepted:true},options);
}
async function executeDiscoveryIdentity(confirmation,options={}){
 return await discoveryIdentityPost('identity-correct',{confirmation},options);
}
