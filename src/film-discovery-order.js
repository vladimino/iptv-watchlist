// Canonical discovery order of one Film. Film owns a single fact on film.id: the first proven discovery time.
// Discovery supplies that time through recordDiscoveryOrder, already verified and bound to the current discovery
// source. The module does not read a clock, an admission time, a need time or a model-input time, and it does not
// mint a Film. A Film admitted from Letterboxd keeps no fact until a proven discovery is recorded.
// Rediscovery does not move a stored time. A merge keeps the earlier proven fact and its provenance. Retiring or
// redirecting an external id does not touch the columns. Unknown and invalid times are refused and never stored;
// a missing fact sorts as 0 and is reported state 'unknown'.
// The ordered read is two index seeks (the same-key tail, then strictly older keys), each bounded by the page.
// The DDL is the contract text. It is not a numbered migration and a deploy does not apply it.
import {database,failed,many,one} from './film-person-authority.js';

export const DISCOVERY_ORDER_EXPR='CASE WHEN discovered_at_ms > 0 THEN discovered_at_ms ELSE 0 END';
export const DISCOVERY_ORDER_STATE="CASE WHEN discovered_at_ms > 0 THEN 'proven' ELSE 'unknown' END";
export const DISCOVERY_ORDER_LIMIT=100;
const COLUMNS=['discovered_at_ms','discovery_source','discovery_generation','discovery_programme_run_id','discovery_proof_digest'];
const FILM_ID=/^film:.+/;
const DIGEST=/^[0-9a-f]{64}$/;

export const FILM_DISCOVERY_ORDER_DDL=`
ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER CHECK (discovered_at_ms IS NULL OR discovered_at_ms > 0);
ALTER TABLE film ADD COLUMN discovery_source TEXT CHECK (discovery_source IS NULL OR discovery_source IN ('discovery','historical'));
ALTER TABLE film ADD COLUMN discovery_generation INTEGER CHECK (discovery_generation IS NULL OR discovery_generation >= 0);
ALTER TABLE film ADD COLUMN discovery_programme_run_id TEXT;
ALTER TABLE film ADD COLUMN discovery_proof_digest TEXT CHECK (discovery_proof_digest IS NULL OR (length(discovery_proof_digest) = 64 AND discovery_proof_digest NOT GLOB '*[^0-9a-f]*'));
CREATE INDEX film_discovery_order ON film ((${DISCOVERY_ORDER_EXPR}) DESC, id);
`.trim();

const COLS=`id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, ${DISCOVERY_ORDER_STATE} AS state`;
// The expression text matches the index. Same-key order is id alone: ordering by the expression as well makes SQLite sort the equal tail.
export function discoveryOrderSql(kind){
 if(kind==='first')return `SELECT ${COLS} FROM film ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT ?`;
 if(kind==='older')return `SELECT ${COLS} FROM film WHERE ${DISCOVERY_ORDER_EXPR} < ? ORDER BY ${DISCOVERY_ORDER_EXPR} DESC, id LIMIT ?`;
 if(kind==='same')return `SELECT ${COLS} FROM film WHERE ${DISCOVERY_ORDER_EXPR} = ? AND id > ? ORDER BY id LIMIT ?`;
 throw failed('film_discovery_invalid');
}

const MERGE_SQL='UPDATE film SET '+COLUMNS.map(column=>column+'=(SELECT CASE WHEN r.discovered_at_ms IS NOT NULL AND (s.discovered_at_ms IS NULL OR r.discovered_at_ms < s.discovered_at_ms) THEN r.'+column+' ELSE s.'+column+' END FROM film s, film r WHERE s.id=? AND r.id=?)').join(', ')+' WHERE id=?';

function mergeParams(to,from){
 const params=[];
 for(let i=0;i<COLUMNS.length;i++)params.push(to,from);
 params.push(to);
 return params;
}

async function schemaState(db){
 const rows=await many(db,"SELECT name FROM pragma_table_info('film')");
 const names=new Set(rows.map(row=>row.name));
 const have=COLUMNS.filter(name=>names.has(name));
 if(have.length===0)return 'absent';
 if(have.length!==COLUMNS.length)return 'partial';
 const index=await one(db,"SELECT 1 AS present FROM sqlite_master WHERE type='index' AND name='film_discovery_order'");
 return index?'ready':'columns';
}

async function requireReady(db){
 const state=await schemaState(db);
 if(state!=='ready')throw failed('film_discovery_schema');
}

export async function discoveryOrderMergeStatement(db,from,to){
 const state=await schemaState(db);
 if(state==='absent')return null;
 if(state==='partial')throw failed('film_discovery_schema');
 return [MERGE_SQL,mergeParams(to,from)];
}

function filmId(value){
 if(typeof value!=='string'||!FILM_ID.test(value)||value.length>200)throw failed('film_discovery_invalid');
 return value;
}
function millis(value){
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0)throw failed('film_discovery_invalid');
 return value;
}
function digest(value){
 if(typeof value!=='string'||!DIGEST.test(value))throw failed('film_discovery_invalid');
 return value;
}
function generationOf(value,required){
 if(value==null&&!required)return null;
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw failed('film_discovery_invalid');
 return value;
}
function programmeOf(value,required){
 if(value==null&&!required)return null;
 if(typeof value!=='string'||!value||value.length>200)throw failed('film_discovery_invalid');
 return value;
}
const DISCOVERY_KEYS=['filmId','discoveredAtMs','generation','programmeRunId','proofDigest'];
const HISTORICAL_KEYS=[...DISCOVERY_KEYS,'attribution'];
function onlyKeys(input,allowed){
 if(!input||typeof input!=='object'||Array.isArray(input))throw failed('film_discovery_invalid');
 for(const key of Object.keys(input))if(!allowed.includes(key))throw failed('film_discovery_invalid');
}

function sameFact(row,source,ms,generation,programme,proof){
 if(!row||row.discovered_at_ms==null)return false;
 const storedGen=row.discovery_generation==null?null:Number(row.discovery_generation);
 return Number(row.discovered_at_ms)===ms&&row.discovery_source===source&&storedGen===generation&&(row.discovery_programme_run_id??null)===(programme??null)&&row.discovery_proof_digest===proof;
}

const SNAPSHOT=`SELECT
 (SELECT discovered_at_ms FROM film WHERE id=?) AS discovered_at_ms,
 (SELECT discovery_source FROM film WHERE id=?) AS discovery_source,
 (SELECT discovery_generation FROM film WHERE id=?) AS discovery_generation,
 (SELECT discovery_programme_run_id FROM film WHERE id=?) AS discovery_programme_run_id,
 (SELECT discovery_proof_digest FROM film WHERE id=?) AS discovery_proof_digest,
 (SELECT 1 FROM film WHERE id=?) AS film_present,
 (SELECT 1 FROM film_redirect WHERE from_id=?) AS redirected`;

function snapshotBinds(film){return [film,film,film,film,film,film,film];}

async function apply(db,update,updateBinds,filmId){
 if(!db||typeof db.batch!=='function')throw failed('film_discovery_unavailable');
 let answers;
 try{
  answers=await db.batch([
   db.prepare(update).bind(...updateBinds),
   db.prepare('SELECT changes() AS n').bind(),
   db.prepare(SNAPSHOT).bind(...snapshotBinds(filmId)),
  ]);
 }catch(error){throw failed('film_discovery_unavailable',error);}
 if(!Array.isArray(answers)||answers.length!==3)throw failed('film_discovery_unavailable');
 const changed=Number(answers[1]?.results?.[0]?.n);
 const row=answers[2]?.results?.[0];
 if(!Number.isInteger(changed)||!row)throw failed('film_discovery_unavailable');
 return {changed,row};
}

function result(outcome,film,row){
 return {outcome,written:outcome==='written',filmId:film,discoveredAtMs:row&&row.discovered_at_ms!=null?Number(row.discovered_at_ms):null,source:row?.discovery_source??null};
}

export async function recordDiscoveryOrder(env,input){
 onlyKeys(input,DISCOVERY_KEYS);
 const film=filmId(input.filmId),ms=millis(input.discoveredAtMs),gen=generationOf(input.generation,true),programme=programmeOf(input.programmeRunId,true),proof=digest(input.proofDigest);
 const db=database(env);
 await requireReady(db);
 const {changed,row}=await apply(db,
  `UPDATE film SET discovered_at_ms=?, discovery_source='discovery', discovery_generation=?, discovery_programme_run_id=?, discovery_proof_digest=?
   WHERE id=? AND discovered_at_ms IS NULL
   AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=film.id)
   AND EXISTS (SELECT 1 FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=? AND programme_run_id=?)
   AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND programme_run_id=?)`,
  [ms,gen,programme,proof,film,gen,programme,programme],film);
 if(changed===1)return result('written',film,row);
 let gate;
 try{gate=await one(db,'SELECT a.mode AS mode, a.cutover AS cutover, a.generation AS generation, a.programme_run_id AS programme_run_id, l.programme_run_id AS lease_programme FROM discovery_authority a LEFT JOIN discovery_lease l ON l.id=1 WHERE a.id=1');}
 catch(error){throw failed('film_discovery_unavailable',error);}
 const current=!!gate&&gate.mode==='d1'&&gate.cutover==='open'&&Number(gate.generation)===gen&&gate.programme_run_id===programme&&gate.lease_programme===programme;
 if(!current)throw failed('film_discovery_stale_source');
 if(row.redirected)throw failed('film_discovery_redirect');
 if(!row.film_present)throw failed('film_discovery_unknown_film');
 if(sameFact(row,'discovery',ms,gen,programme,proof))return result('replay',film,row);
 return result('conflict',film,row);
}

export async function attributeHistoricalDiscovery(env,input){
 onlyKeys(input,HISTORICAL_KEYS);
 if(!input.attribution||input.attribution.proven!==true||Object.keys(input.attribution).some(key=>key!=='proven'))throw failed('film_discovery_unproven');
 const film=filmId(input.filmId),ms=millis(input.discoveredAtMs),gen=generationOf(input.generation,false),programme=programmeOf(input.programmeRunId,false),proof=digest(input.proofDigest);
 const db=database(env);
 await requireReady(db);
 const {changed,row}=await apply(db,
  `UPDATE film SET discovered_at_ms=?, discovery_source='historical', discovery_generation=?, discovery_programme_run_id=?, discovery_proof_digest=?
   WHERE id=? AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=film.id)
   AND (discovered_at_ms IS NULL OR discovered_at_ms > ?)`,
  [ms,gen,programme,proof,film,ms],film);
 if(changed===1)return result('written',film,row);
 if(row.redirected)throw failed('film_discovery_redirect');
 if(!row.film_present)throw failed('film_discovery_unknown_film');
 if(sameFact(row,'historical',ms,gen,programme,proof))return result('replay',film,row);
 return result('kept',film,row);
}

function pageRow(row){
 return {filmId:row.film_id,discoveredMs:Number(row.discovered_ms),state:row.state};
}

export async function readDiscoveryOrder(env,{after=null,limit=DISCOVERY_ORDER_LIMIT}={}){
 if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>DISCOVERY_ORDER_LIMIT)throw failed('film_discovery_bounded');
 let cursor=null;
 if(after!=null){
  if(!after||typeof after!=='object'||Array.isArray(after))throw failed('film_discovery_invalid');
  for(const key of Object.keys(after))if(key!=='discoveredMs'&&key!=='filmId')throw failed('film_discovery_invalid');
  if(typeof after.discoveredMs!=='number'||!Number.isSafeInteger(after.discoveredMs)||after.discoveredMs<0)throw failed('film_discovery_invalid');
  cursor={discoveredMs:after.discoveredMs,filmId:filmId(after.filmId)};
 }
 const db=database(env);
 await requireReady(db);
 const rows=[];
 if(cursor){
  const same=await many(db,discoveryOrderSql('same'),[cursor.discoveredMs,cursor.filmId,limit]);
  for(const row of same)rows.push(pageRow(row));
 }
 if(rows.length<limit){
  const older=cursor
   ?await many(db,discoveryOrderSql('older'),[cursor.discoveredMs,limit-rows.length])
   :await many(db,discoveryOrderSql('first'),[limit]);
  for(const row of older)rows.push(pageRow(row));
 }
 return {rows};
}
