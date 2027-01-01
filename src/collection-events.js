// ADR 0321 decision 8 (AIR-1265): the `collection` Events of the «Списки» category. Events owns the history; this module only builds them.
// An owner action publishes its Event in ONE D1 batch with the change (the change is the publisher's checked witness), so a change and its Event are both committed or neither is.
// Where Events are not installed or not on D1 the change is stored without an Event; any other Events failure refuses the change, and the owner repeats it.
import {publishEvent} from './event-record-store.js';
import {many,one} from './film-person-authority.js';
import {sha256Hex} from './sha256-sync.js';

export const COLLECTION_EVENT_TYPE='collection';
const UNAVAILABLE=new Set(['event_authority_legacy','event_record_schema_absent']);

// A collection Event: `details` is what happened, the `collection` source is the indexed way back to it, a Film is a reference (no film_id column: a later merge must stay possible).
// A batch change (AIR-1324) names its Films as `member` references, so the served Event keeps all of them.
const filmRef=(role,ord,film)=>({role,ord,sourceKind:film.lid?'letterboxd':film.tmdb?'tmdb':'film_id',sourceRef:film.lid||(film.tmdb?'tmdb_'+film.tmdb:film.filmId),
 title:film.title??null,year:film.year??null,...(film.tmdb?{tmdb:String(film.tmdb)}:{})});
export function collectionEventInput({id=crypto.randomUUID(),at=new Date().toISOString(),kind,collectionId=null,name=null,film=null,films=null,...facts}){
 const details={kind,...(collectionId?{collectionId,name}:{}),...(film?{filmId:film.filmId}:{}),...facts};
 const refs=film?[filmRef('film',0,film)]:(films??[]).map((item,ord)=>filmRef('member',ord,item));
 return {id,type:COLLECTION_EVENT_TYPE,occurredAt:at,phase:null,details,refs,sources:collectionId?[{kind:'collection',ord:0,ref:collectionId}]:[]};
}
// The identity of an Event that a retry must not repeat. Ids of any length hash into the Event id bound.
export const collectionEventId=(...parts)=>'collection:'+sha256Hex(JSON.stringify(parts)).slice(0,40);

export async function readEventFilm(db,filmId){
 const row=await one(db,"SELECT f.original_title AS title,m.year AS year,(SELECT value FROM film_external_id e WHERE e.film_id=f.id AND e.scheme='letterboxd' AND e.trusted=1 AND e.conflicting=0 LIMIT 1) AS lid,"
  +"(SELECT value FROM film_external_id e WHERE e.film_id=f.id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 LIMIT 1) AS tmdb FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id=?",[filmId]);
 return {filmId,lid:row?.lid??null,tmdb:row?.tmdb??null,title:row?.title??null,year:row?.year==null?null:Number(row.year)};
}

// `statement` = [sql,params] that changes exactly `changes` rows (one by default) when there is something to announce.
// An Event already stored under a deterministic id means a concurrent caller committed the change with it (the loser's body differs only in its own `at` or counts).
// -> 1 (change and Event committed) | 0 (the statement changes nothing, nothing committed) | null (no Events here: the caller writes the change alone).
export async function publishChange(env,db,[sql,params],input,changes=1){
 try{await publishEvent(env,input,{witness:[{statement:db.prepare(sql).bind(...params),changes}]});return changes;}
 catch(error){
  if(error?.code==='event_witness_unmatched'||error?.code==='event_identity_conflict')return 0;
  if(UNAVAILABLE.has(error?.code))return null;
  throw error;
 }
}

// The completion date is history, not state: the newest `completed` Event of each collection that still owes a reopening. -> Map(collectionId -> ISO time). Never throws, never writes.
export async function readCompletedAt(db,collectionIds){
 const out=new Map();
 if(!collectionIds.length)return out;
 try{
  const rows=await many(db,"SELECT s.ref AS id,MAX(e.occurred_at) AS at FROM json_each(?) c JOIN collection_baseline b ON b.collection_id=c.value AND b.completion_outstanding=1"
   +" JOIN event_source s ON s.kind='collection' AND s.ref=c.value JOIN event_record e ON e.id=s.event_id AND e.gen=s.gen WHERE e.type='collection' AND json_extract(e.details,'$.kind')='completed' GROUP BY s.ref",[JSON.stringify(collectionIds)]);
  for(const row of rows)out.set(row.id,row.at);
 }catch{/* an unreadable history shows no date, never a guessed one */}
 return out;
}
