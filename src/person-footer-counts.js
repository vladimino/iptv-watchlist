// AIR-1184 (ADR 0309): the Person counts of the status footer. The counts are kept by the triggers of migrations/staged/person-footer-counts.sql; this module
// reads the one totals row and holds the statements of the operator backfill, drift check and repair (scripts/person-footer-counts.mjs). The Worker writes nothing.
import {database} from './film-person-authority.js';

export const COLUMNS=Object.freeze(['listed','ru_name','portrait','name_queue','portrait_queue','queued','deferred','no_source','attention']);
export const BACKFILL_PAGE=500;
export const TOTALS_SQL='SELECT '+COLUMNS.join(',')+',ready FROM person_footer_totals WHERE id=1';
const absent=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));

// -> {total, ruName, portrait, nameQueue, portraitQueue, queued, deferred, noSource, attention} or null: the schema is not applied, the backfill has not
// finished, or a number is not a count. Null is «no number», never zeros. Any other read failure is thrown.
export async function readPersonFooterCounts(env){
 const db=database(env);
 let row;
 try{row=typeof db?.prepare==='function'?await db.prepare(TOTALS_SQL).first():await db.get(TOTALS_SQL,[]);}
 catch(error){if(absent(error))return null;throw error;}
 if(!row||row.ready!==1||!COLUMNS.every(column=>Number.isInteger(row[column])&&row[column]>=0))return null;
 return {total:row.listed,ruName:row.ru_name,portrait:row.portrait,nameQueue:row.name_queue,portraitQueue:row.portrait_queue,queued:row.queued,deferred:row.deferred,noSource:row.no_source,attention:row.attention};
}

const literal=text=>"'"+String(text).replaceAll("'","''")+"'";
const pageSize=value=>{if(!Number.isInteger(value)||value<1||value>2000)throw new RangeError('person_footer_page');return value;};
const list=prefix=>COLUMNS.map(column=>prefix+column).join(',');
const SAME=COLUMNS.map(column=>`f.${column}=v.${column}`).join(' AND ');
const DIFFERS=`(v.listed=1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id=v.person_id)) AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id=v.person_id AND ${SAME})`;
const pageIds=(after,size)=>`SELECT id FROM person WHERE id>${after} ORDER BY id LIMIT ${size}`;

// One backfill page: recompute the Persons after the stored cursor, then move the cursor. Both statements are idempotent, so an interrupted or repeated page is safe.
export function backfillStatements(size=BACKFILL_PAGE){
 const n=pageSize(size),cursor='(SELECT cursor FROM person_footer_totals WHERE id=1)';
 return [
  `INSERT INTO person_footer_flags (person_id,${list('')}) SELECT v.person_id,${list('v.')} FROM person_footer_flags_now v WHERE v.person_id IN (${pageIds(cursor,n)}) AND ${DIFFERS} ON CONFLICT (person_id) DO UPDATE SET ${COLUMNS.map(column=>`${column}=excluded.${column}`).join(',')}`,
  `UPDATE person_footer_totals SET ready=CASE WHEN EXISTS (SELECT 1 FROM person WHERE id>person_footer_totals.cursor ORDER BY id LIMIT 1 OFFSET ${n}) THEN ready ELSE 1 END,cursor=COALESCE((SELECT MAX(id) FROM (${pageIds('person_footer_totals.cursor',n)})),cursor) WHERE id=1`,
 ];
}
export const PROGRESS_SQL='SELECT ready,cursor,listed,EXISTS (SELECT 1 FROM person WHERE id>person_footer_totals.cursor) AS more FROM person_footer_totals WHERE id=1';
// Read only. One scan of the flags table: every stored total against the sum of the flags.
export const TOTALS_DRIFT_SQL='SELECT '+COLUMNS.map(column=>`t.${column}-s.${column} AS ${column}`).join(',')+' FROM person_footer_totals t,(SELECT '+COLUMNS.map(column=>`COALESCE(SUM(${column}),0) AS ${column}`).join(',')+' FROM person_footer_flags) s WHERE t.id=1';
// Read only, one keyset page: the Persons whose stored flags differ from a recount, and the last id of the page (null at the end).
export function pageDriftStatement(after='',size=BACKFILL_PAGE){
 const ids=pageIds(literal(after),pageSize(size));
 return `SELECT (SELECT MAX(id) FROM (${ids})) AS last,(SELECT COUNT(*) FROM person_footer_flags_now v WHERE v.person_id IN (${ids}) AND ${DIFFERS}) AS drifted`;
}
// Repair: walk every Person again (only differing rows are written) and set the totals to the sums. `ready` is kept, so the footer keeps its numbers.
export const REPAIR_RESET_SQL="UPDATE person_footer_totals SET cursor='' WHERE id=1";
export const REPAIR_TOTALS_SQL=`UPDATE person_footer_totals SET (${list('')})=(SELECT ${COLUMNS.map(column=>`COALESCE(SUM(${column}),0)`).join(',')} FROM person_footer_flags) WHERE id=1`;
