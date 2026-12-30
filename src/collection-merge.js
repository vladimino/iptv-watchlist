// ADR 0321 decision 3 (AIR-1259): the Collections statements `mergeFilms` puts in its batch before the retired Film is deleted. No imports: the Worker bundle takes this text itself.
// Duplicates unite and the earliest time is kept. A recommendation's `added_at` is immutable (trigger `collection_recommendation_fixed`), so a later survivor row is deleted and the retired Film's
// earlier row moves onto its key; a row is never INSERT OR REPLACEd. Exclusions of either side end on the survivor. None while the tables are absent (schema below 119).
const PRESENT="SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='collection_recommendation'";
// `keys` are the columns that, with `film_id`, make a row unique; `stamp` is the time that decides which of two rows stays.
function unite(table,keys,stamp,from,to){
 const same=keys.map(key=>' AND other.'+key+'='+table+'.'+key).join('');
 return [
  ['DELETE FROM '+table+' WHERE film_id=? AND EXISTS (SELECT 1 FROM '+table+' other WHERE other.film_id=?'+same+' AND other.'+stamp+'<'+table+'.'+stamp+')',[to,from]],
  ['DELETE FROM '+table+' WHERE film_id=? AND EXISTS (SELECT 1 FROM '+table+' other WHERE other.film_id=?'+same+')',[from,to]],
  ['UPDATE '+table+' SET film_id=? WHERE film_id=?',[to,from]],
 ];
}
export async function collectionMergeStatements(db,from,to){
 if(!(await db.prepare(PRESENT).bind().first()))return [];
 return [
  ...unite('collection_recommendation',['collection_id','source_key'],'added_at',from,to),
  ...unite('collection_manual_addition',['collection_id'],'added_at',from,to),
  ...unite('collection_exclusion',['collection_id'],'excluded_at',from,to),
  ...unite('collection_global_exclusion',[],'excluded_at',from,to),
  ['UPDATE collection_import_item SET film_id=? WHERE film_id=?',[to,from]],
  // The baseline is transition detection only: the united member is watched when either side was.
  ['UPDATE collection_baseline_member SET watched=1 WHERE film_id=? AND EXISTS (SELECT 1 FROM collection_baseline_member other WHERE other.film_id=? AND other.collection_id=collection_baseline_member.collection_id AND other.watched=1)',[to,from]],
  ['DELETE FROM collection_baseline_member WHERE film_id=? AND EXISTS (SELECT 1 FROM collection_baseline_member other WHERE other.film_id=? AND other.collection_id=collection_baseline_member.collection_id)',[from,to]],
  ['UPDATE collection_baseline_member SET film_id=? WHERE film_id=?',[to,from]],
 ];
}
