// Browser client of /api/collections (AIR-1264), behind the same Cloudflare Access session as the page. Reads are GETs; every write is one same-origin JSON POST of one command.
const COLLECTIONS_API='/api/collections';
async function collectionsCall(path,init){
 let response;
 try{response=await fetch(COLLECTIONS_API+path,{credentials:'same-origin',cache:'no-store',...init});}
 catch{return {ok:false,status:0,error:'network',body:null};}
 let body=null;
 try{body=await response.json();}catch{body=null;}
 if(!response.ok)return {ok:false,status:response.status,error:body&&typeof body.error==='string'?body.error:'http_'+response.status,body};
 // A 2xx that is not a readable JSON object says nothing about what happened: never a success.
 if(!body||typeof body!=='object')return {ok:false,status:response.status,error:'unreadable',body:null};
 return {ok:true,status:response.status,error:null,body};
}
const collectionsGet=(path,params)=>{
 const search=new URLSearchParams(Object.entries(params||{}).filter(([,value])=>value!==undefined&&value!==null&&value!=='')).toString();
 return collectionsCall(path+(search?'?'+search:''),{headers:{Accept:'application/json'}});
};
const collectionsPost=command=>collectionsCall('',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'collections'},body:JSON.stringify(command)});
// A write's outcome is unknown when no answer arrived or it cannot be read: a platform 5xx can follow a committed batch.
const collectionsUnknown=result=>!result.ok&&(result.status===0||result.status>=500||result.error==='unreadable');
// Catalogue search of the Film to add (GET /api/catalog/search, the public reader). A page may hold no Film and still have `next` (its work bound): it is followed a few times.
// -> {films, more} or null when the search did not answer. `more` says an empty answer is not the end.
async function collectionsFindFilm(query){
 try{
  let cursor='';
  for(let page=0;page<4;page++){
   const response=await fetch('/api/catalog/search?'+new URLSearchParams(cursor?{q:query,cursor}:{q:query}),{credentials:'same-origin',headers:{Accept:'application/json'}});
   const body=response.ok?await response.json():null;
   if(!Array.isArray(body?.items))return null;
   const films=body.items.map(entry=>entry.film||entry).filter(film=>film.filmId);
   cursor=typeof body.next==='string'?body.next:'';
   if(films.length||!cursor)return {films,more:!!cursor};
  }
  return {films:[],more:true};
 }catch{return null;}
}
// The «Списки» limits are owner settings: read with the other Admin values and written one key at a time by the settings write (compare-and-swap on the revision shown).
async function collectionsSettingsCall(init){
 let response,body=null;
 try{response=await fetch('/api/admin/settings/values',{credentials:'same-origin',cache:'no-store',...init});}
 catch{return {status:0,body:null};}
 try{body=await response.json();}catch{body=null;}
 return {status:response.status,body};
}
const collectionsLimitsGet=()=>collectionsSettingsCall({headers:{Accept:'application/json'}});
const collectionsLimitPost=command=>collectionsSettingsCall({method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-IPTV-Admin-Action':'owner_setting'},body:JSON.stringify(command)});
