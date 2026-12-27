// AIR-1195 / ADR 0311: the condition a reader puts inside its own statement to leave removed Films out, so no read is added.
// Pure, no imports: a Worker bundle scope takes this text itself (scripts/bundle-scope.mjs), so no scope needs a preamble or a load order for it.

// `column` is the statement's Film id. It can also be selected as a column: 1 for a Film that is not removed.
// It must name its table: the view has a `film_id` of its own, which a bare name would bind to, and every Film would read as removed.
export function notRemoved(column){
 if(!/^[A-Za-z_]+\.[A-Za-z_]+$/.test(column))throw new Error('film_removal_column_unqualified');
 return `NOT EXISTS (SELECT 1 FROM film_removed rm WHERE rm.film_id=${column})`;
}
// A condition that reads one row per candidate is put behind the «anything removed?» test `NOT EXISTS (SELECT 1 FROM film_removed) OR …`: it is asked once per statement, so nothing more is read while no Film is removed.
// Runs `run(sql)`, where `sql(text)` answers the statement to prepare. While the view is absent (decision 12, before migration 0113) the same work runs once more
// with every condition made true; any other failure is the reader's own failure.
export async function removalAware(run){
 try{return await run(text=>text);}
 catch(error){
  if(!/no such table: (main\.)?film_removed\b/.test(String(error?.message)+' '+String(error?.cause?.message)))throw error;
  return run(text=>text.replace(/NOT EXISTS \(SELECT 1 FROM film_removed(?: rm WHERE rm\.film_id=[A-Za-z_.]+)?\)/g,'1'));
 }
}
