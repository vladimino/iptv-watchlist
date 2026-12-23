// AIR-1035 (ADR 0243 amendment): film.personal_updated_at (migration 0096), the time of the owner's last real change of a Film: Watchlist add/remove, watched/unwatched,
// rating, «Начал просмотр» and «Особо жду». Display order only, no authority for any fact. While the column is absent every writer behaves as before.
import {database} from './film-person-authority.js';

const COLUMN_SQL="SELECT 1 AS present FROM pragma_table_info('film') WHERE name='personal_updated_at'";
const TOUCH_SQL='UPDATE film SET personal_updated_at=? WHERE id=? AND (personal_updated_at IS NULL OR personal_updated_at<?)';
// The later of the two on a merge; the retired Film is deleted by the same batch.
const MERGE_SQL='UPDATE film SET personal_updated_at=(SELECT personal_updated_at FROM film WHERE id=?) WHERE id=? '
 +"AND (SELECT personal_updated_at FROM film WHERE id=?)>COALESCE(personal_updated_at,'')";
const present=new WeakMap();

// Only a positive answer is cached: the migration may be applied while an isolate lives. A failed probe answers false, so an owner action is never refused because of this column.
export async function personalUpdatedPresent(db){
 if(!db)return false;
 if(present.get(db))return true;
 try{
  const found=!!(await db.prepare(COLUMN_SQL).bind().first());
  if(found)present.set(db,true);
  return found;
 }catch{return false;}
}
const iso=at=>new Date(Number.isFinite(Date.parse(at))?Date.parse(at):Date.now()).toISOString();

// Companion statements for the batch of a real change.
export async function personalTouchStatements(db,filmId,at){
 if(!(await personalUpdatedPresent(db)))return [];
 const stamp=iso(at);
 return [[TOUCH_SQL,[stamp,filmId,stamp]]];
}
export async function personalMergeStatements(db,from,to){
 return (await personalUpdatedPresent(db))?[[MERGE_SQL,[from,to,from]]]:[];
}
// After a write that committed on its own. Best effort: the write already happened.
export async function touchFilm(env,filmId,at){
 try{
  const db=database(env);
  for(const [sql,params] of await personalTouchStatements(db,filmId,at))await db.prepare(sql).bind(...params).run();
 }catch(error){console.error('personal_updated_at',error?.message||error);}
}
