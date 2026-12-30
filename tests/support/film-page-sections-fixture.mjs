// What the typed Film read with `?sections=watchlist,availability,personal,predictions,rarity` answers (docs/reference/api/catalog.md "Film page sections"), for page tests.
export const FILM_SECTIONS_QUERY='?sections=watchlist,availability,personal,predictions,rarity';
// Sections of a Film about which D1 holds exactly what a loaded programme row and its view-index item hold.
export function sectionsOf(row,item={}){
 const fact=value=>value===undefined||value===null?{state:'unknown'}:{state:'present',value};
 const prediction=item.prediction||null,fingerprint=item.fingerprint||null;
 return {
  watchlist:{state:'present',member:!row?.catalogOnly},
  availability:{state:'present',coverage:'known_only',programmeRunId:'G1',generation:1,shows:(row?.shows||[]).map(({channel,channelId,start,end})=>({channelId:channelId??channel,channel,start,end})),lifecycle:null},
  personal:{state:'present',watched:fact(item.watched),rating:fact(item.actualRating),coverage:{state:'complete'}},
  predictions:{state:'present',route:'legacy',prediction,fingerprint:fingerprint?{plotMechanics:fingerprint.plotMechanics||[],moodIds:fingerprint.moodIds||item.moodIds||[],execution:fingerprint.execution||{}}:null,freshness:{state:prediction?.stale?'stale':prediction?.compatibility==='compatible'?'compatible':'current'}},
 };
}
