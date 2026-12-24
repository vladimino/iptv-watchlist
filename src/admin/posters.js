// Owner-only poster coverage read behind the existing Cloudflare Access application: GET /api/admin/posters (AIR-816, ADR 0244 node D8a). The numbers
// are the ONE canonical derivation (`CanonicalPosterRead.canonicalPosterCoverage`), the same one Admin health and the Monitor read: canonical Films with a
// displayable `film_metadata.poster`, and the rest split into "core not enriched yet", "the source has none" and "unproved". Every fact is D1; no R2
// object, no Discovery row, no TMDB call, no lease, no write. A failed read is `null` numbers with a problem code, never zero. It offers no run: the
// maintenance route POST /api/enrichment/catalog/posters writes `discovery_admission.poster`, which is not the poster any proven Film shows.
// The contract is docs/reference/api/admin.md.
async function adminPosterCoverage(env){
 if(typeof CanonicalPosterRead==='undefined')return {coverage:null,gaps:null};
 return CanonicalPosterRead.canonicalPosterCoverage(env);
}
// The current canonical title of the sampled Films. A title is presentation: without one the page shows the Film id, and the numbers stand.
async function adminPosterTitles(env,ids){
 if(!ids.length)return new Map();
 try{return (await canonicalDisplayTitles(env,ids)).titles;}catch{return new Map();}
}
async function adminPostersRoute(request,env){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 const {coverage}=await adminPosterCoverage(env);
 if(!coverage)return adminError('storage_unavailable',503);
 const observedAt=new Date().toISOString();
 const titles=await adminPosterTitles(env,Object.values(coverage.sample).flat().map(item=>item.filmId));
 const titled=item=>{const title=titles.get(item.filmId);return {...item,title:title&&title.tier!=='owner_conflict'&&typeof title.value==='string'&&title.value.trim()?title.value.trim().slice(0,200):null};};
 return json({schemaVersion:2,observedAt,...coverage,sample:Object.fromEntries(Object.entries(coverage.sample).map(([name,list])=>[name,list.map(titled)]))});
}
