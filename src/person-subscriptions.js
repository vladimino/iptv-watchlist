// AIR-1135 / ADR 0291 (Accepted), stage 2: the Person bell. One table, `person_subscription` (migration 0105), holds intent only: a row is a subscription. While the table is absent every caller behaves as before.
// No foreign key to `person`: a stored id that was merged since is resolved through `person_redirect` (bounded), and a subscription covers the surviving Person and every id retired into it.
import {database,many,one} from './film-person-authority.js';

export const PERSON_SUBSCRIPTIONS_CONTRACT='person-subscriptions/1';
const HOPS=8;   // the redirect depth bound of the Person identity resolver (resolvePersonId)
const TABLE_SQL="SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='person_subscription'";
const ALL_SQL='SELECT person_id,subscribed_at FROM person_subscription ORDER BY subscribed_at,person_id';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_person_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.from_id=f.id WHERE f.depth<'+HOPS+') SELECT root,id FROM f ORDER BY depth';
// By the index person_redirect_by_target.
const FAMILY_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.from_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.to_person_id=f.id WHERE f.depth<'+HOPS+') SELECT root,id FROM f';
const RECORD_SQL='SELECT 1 AS present FROM person_record WHERE person_id=? LIMIT 1';
const INSERT_SQL='INSERT INTO person_subscription (person_id,subscribed_at) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM person_subscription WHERE person_id IN (SELECT value FROM json_each(?))) ON CONFLICT(person_id) DO NOTHING';
const DELETE_SQL='DELETE FROM person_subscription WHERE person_id IN (SELECT value FROM json_each(?))';
const READ_SQL='SELECT MIN(subscribed_at) AS at FROM person_subscription WHERE person_id IN (SELECT value FROM json_each(?))';
const list=values=>JSON.stringify(values);

export async function personSubscriptionsPresent(env){
 const db=database(env);
 return !!db&&!!(await one(db,TABLE_SQL));
}

// Map(stored or requested id -> surviving id). Ordered by depth, so the deepest target wins.
async function survivorsOf(db,ids){
 return new Map((await many(db,SURVIVOR_SQL,[list(ids)])).map(row=>[row.root,row.id]));
}
export async function personFamilies(db,survivors){
 const out=new Map(survivors.map(id=>[id,new Set([id])]));
 for(const row of await many(db,FAMILY_SQL,[list(survivors)]))out.get(row.root).add(row.id);
 return new Map([...out].map(([id,family])=>[id,[...family]]));
}

// Map(surviving Person id -> {subscribedAt, family}). Two rows that now name one Person are one subscription with the earlier time.
export async function readSubscribedPersons(db){
 const rows=await many(db,ALL_SQL);
 if(!rows.length)return new Map();
 const survivor=await survivorsOf(db,rows.map(row=>row.person_id)),at=new Map();
 for(const row of rows){const id=survivor.get(row.person_id)??row.person_id;if(!at.has(id))at.set(id,row.subscribed_at);}
 const families=await personFamilies(db,[...at.keys()]);
 return new Map([...at].map(([id,subscribedAt])=>[id,{subscribedAt,family:families.get(id)}]));
}

export async function readPersonSubscriptions(env){
 const persons=await readSubscribedPersons(database(env));
 return {contract:PERSON_SUBSCRIPTIONS_CONTRACT,subscriptions:[...persons].map(([personId,{subscribedAt}])=>({personId,subscribedAt}))};
}

// Idempotent set-state. A repeated "on" keeps the epoch; "off" removes the rows of every id of the Person. null: no such Person (only "on" requires one).
export async function setPersonSubscription(env,requestedId,subscribed,{nowMs=Date.now()}={}){
 const db=database(env);
 const personId=(await survivorsOf(db,[requestedId])).get(requestedId)??requestedId;
 const family=(await personFamilies(db,[personId])).get(personId);
 if(subscribed){
  if(!(await one(db,RECORD_SQL,[personId])))return null;
  await db.prepare(INSERT_SQL).bind(personId,new Date(nowMs).toISOString(),list(family)).run();
 }else await db.prepare(DELETE_SQL).bind(list(family)).run();
 const at=(await one(db,READ_SQL,[list(family)]))?.at??null;
 return {personId,subscribed:at!==null,subscribedAt:at};
}
