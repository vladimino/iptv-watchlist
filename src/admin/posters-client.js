// Browser client of the poster page, behind the same Cloudflare Access session as the page: one GET to /api/admin/posters. The page has no write.
async function loadPosterCoverage(options={}){
 return adminCall('/posters',{},{fetch:options.fetch,signal:options.signal});
}
