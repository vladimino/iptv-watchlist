// ADR 0271 decision 1: the HTML document `/person/<segment>`. Shell: nothing is read, so nothing is proven absent and the document is the
// 200 shell. AIR-999 adds the verdict statuses here (`302` with `location` for a redirect, `404` for absent) without touching worker.js.
// `segment` is the raw, still percent-encoded path segment; `url` is the request URL (a redirect keeps its query).
// build.mjs already supplies FilmPersonAuthority.database, CanonicalPersonReader and PersonSearchReader bindings to this module.
export async function personDocumentStatus(env,segment,url){
 return {status:200,location:null};
}
