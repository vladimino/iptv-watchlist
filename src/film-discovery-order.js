// Canonical discovery order of one Film. Film owns a single fact on film.id: the first proven discovery time.
// A live write takes a trusted envelope and checks it against the committed discovery admission, the trusted
// external id, the current discovery authority, the exact lease holder and the open Film authority. The stored
// instant is the envelope's verified time. Date.now is used only to test the lease expiry, the same comparison
// the discovery fence already makes; it is never the stored fact. The module does not mint a Film and does not
// read an admission clock, a need time or a model-input time. A Film admitted from Letterboxd keeps no fact
// until a source-bound discovery is recorded.
// Rediscovery does not move a stored proven fact. A merge keeps the earlier proven fact and its provenance.
// An unknown or incoherent timestamp does not outrank a proven fact, and a verified write may fill one.
// Retiring or redirecting an external id does not touch the columns. A time without a coherent provenance
// tuple sorts as 0 and is reported state 'unknown'.
// The ordered read is two index seeks (the same-key tail, then strictly older keys), each bounded by the page.
// The tie-break is SQLite BINARY order of film.id. That is not localeCompare('en').
// The DDL is the contract text. The numbered file is migrations/0078_film_discovery_order.sql. A deploy does not apply it.
import {digestOf} from './canonical-digest.js';
import {database,failed,many,one} from './film-person-authority.js';

function provenTuple(alias){
 const column=name=>alias?alias+'.'+name:name;
 const raw=`${column('discovered_at_ms')} > 0 AND ${column('discovery_proof_digest')} IS NOT NULL AND ((${column('discovery_source')}='discovery' AND ${column('discovery_generation')}>=0 AND ${column('discovery_programme_run_id')} IS NOT NULL) OR (${column('discovery_source')}='historical' AND ${column('discovery_generation')} IS NULL AND ${column('discovery_programme_run_id')} IS NULL))`;
 // COALESCE makes the predicate 0 or 1. NOT of a NULL comparison is NULL, so an incomplete tuple would not match a write or a merge.
 return `COALESCE((${raw}),0)`;
}
const PROVEN_TUPLE=provenTuple('');
export const DISCOVERY_ORDER_EXPR=`CASE WHEN ${PROVEN_TUPLE} THEN discovered_at_ms ELSE 0 END`;
export const DISCOVERY_ORDER_STATE=`CASE WHEN ${PROVEN_TUPLE} THEN 'proven' ELSE 'unknown' END`;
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

const TAKE_RETIRED=`(${provenTuple('r')}) AND (NOT (${provenTuple('s')}) OR r.discovered_at_ms < s.discovered_at_ms)`;
const MERGE_SQL='UPDATE film SET '+COLUMNS.map(column=>column+'=(SELECT CASE WHEN '+TAKE_RETIRED+' THEN r.'+column+' ELSE s.'+column+' END FROM film s, film r WHERE s.id=? AND r.id=?)').join(', ')+' WHERE id=?';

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
const DISCOVERY_KEYS=['filmId','discoveredAtMs','generation','programmeRunId','tmdbId','mediaKind','observationKey','leaseId','proofDigest'];
const HISTORICAL_KEYS=['filmId','discoveredAtMs','proofDigest','attribution'];
function onlyKeys(input,allowed){
 if(!input||typeof input!=='object'||Array.isArray(input))throw failed('film_discovery_invalid');
 for(const key of Object.keys(input))if(!allowed.includes(key))throw failed('film_discovery_invalid');
}
function mediaKindOf(value){
 if(value==='movie'||value==='tv')return value;
 throw failed('film_discovery_invalid');
}
function tmdbIdOf(value){
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0)throw failed('film_discovery_invalid');
 return String(value);
}
function tokenOf(value){
 if(typeof value!=='string'||!value||value.length>200)throw failed('film_discovery_invalid');
 return value;
}
function observationOf(value){
 if(value==null)return null;
 return tokenOf(value);
}
function isoUtc(ms){
 const date=new Date(ms);
 if(date.getTime()!==ms)throw failed('film_discovery_invalid');
 return date.toISOString();
}
function catalogKey(kind,tmdbId){return (kind==='tv'?'tmdb_tv_':'tmdb_')+tmdbId;}
function canonicalIdentity(kind,tmdbId){return (kind==='tv'?'tmdb_tv:':'tmdb:')+tmdbId;}
function externalScheme(kind){return kind==='tv'?'tmdb_tv':'tmdb';}

// The digest of the committed source content. A caller-supplied hex string is proof only when it is this digest.
export async function discoveryOrderProofDigest(witness){
 const film=filmId(witness.filmId),ms=millis(witness.discoveredAtMs),kind=mediaKindOf(witness.mediaKind),tmdbId=tmdbIdOf(witness.tmdbId);
 return digestOf({v:1,kind:'discovery',filmId:film,tmdbId,mediaKind:kind,discoveredAtMs:ms,discoveredAt:isoUtc(ms),generation:generationOf(witness.generation,true),programmeRunId:programmeOf(witness.programmeRunId,true),observationKey:observationOf(witness.observationKey)});
}
// Historical provenance is not a live programme. The digest binds the Film, the instant and the evidence key the producer already proved.
export async function historicalDiscoveryProofDigest(witness){
 return digestOf({v:1,kind:'historical',filmId:filmId(witness.filmId),discoveredAtMs:millis(witness.discoveredAtMs),evidenceKey:tokenOf(witness.evidenceKey)});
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

const FILM_AUTHORITY_SQL="EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open')";
const SOURCE_FENCE_SQL=`EXISTS (SELECT 1 FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=? AND programme_run_id=?)
   AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>? AND programme_run_id=?)
   AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state<>'loading')`;
const WITNESS_SQL=`EXISTS (SELECT 1 FROM discovery_admission d WHERE d.film_id=? AND d.tmdb_id=? AND d.media_kind=? AND d.canonical_identity=? AND d.state='current' AND d.programme_run_id=? AND d.generation=? AND d.observation_key IS ? AND json_extract(d.payload_json,'$.discoveredAt')=?)
   AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=film.id AND e.scheme=? AND e.value=? AND e.trusted=1 AND e.conflicting=0)`;

async function filmAuthority(db){
 let marker;
 try{marker=await one(db,'SELECT mode, cutover FROM film_person_authority WHERE id=1');}
 catch(error){throw failed('film_discovery_unavailable',error);}
 if(marker&&marker.mode==='d1'&&marker.cutover==='open')return;
 if(marker&&marker.mode==='d1'&&marker.cutover==='held')throw failed('film_person_held');
 if(marker)throw failed('film_person_not_open');
 throw failed('film_person_unavailable');
}

export async function recordDiscoveryOrder(env,input){
 onlyKeys(input,DISCOVERY_KEYS);
 const film=filmId(input.filmId),ms=millis(input.discoveredAtMs),gen=generationOf(input.generation,true),programme=programmeOf(input.programmeRunId,true);
 const kind=mediaKindOf(input.mediaKind),tmdbId=tmdbIdOf(input.tmdbId),observationKey=observationOf(input.observationKey),leaseId=tokenOf(input.leaseId);
 const proof=digest(input.proofDigest);
 const expected=await discoveryOrderProofDigest({filmId:film,discoveredAtMs:ms,generation:gen,programmeRunId:programme,tmdbId:Number(tmdbId),mediaKind:kind,observationKey});
 if(proof!==expected)throw failed('film_discovery_unproven');
 const discoveredAt=isoUtc(ms);
 const db=database(env);
 await requireReady(db);
 const leaseNow=Date.now();
 const witness=[catalogKey(kind,tmdbId),tmdbId,kind,canonicalIdentity(kind,tmdbId),programme,gen,observationKey,discoveredAt,externalScheme(kind),tmdbId];
 const {changed,row}=await apply(db,
  `UPDATE film SET discovered_at_ms=?, discovery_source='discovery', discovery_generation=?, discovery_programme_run_id=?, discovery_proof_digest=?
   WHERE id=? AND NOT (${PROVEN_TUPLE})
   AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=film.id)
   AND ${FILM_AUTHORITY_SQL}
   AND ${SOURCE_FENCE_SQL}
   AND ${WITNESS_SQL}`,
  [ms,gen,programme,proof,film,gen,programme,leaseId,leaseNow,programme,...witness],film);
 if(changed===1)return result('written',film,row);
 await filmAuthority(db);
 let gate;
 try{gate=await one(db,`SELECT 1 AS ok FROM discovery_authority a WHERE a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.generation=? AND a.programme_run_id=? AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>? AND programme_run_id=?) AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state<>'loading')`,[gen,programme,leaseId,leaseNow,programme]);}
 catch(error){throw failed('film_discovery_unavailable',error);}
 if(!gate)throw failed('film_discovery_stale_source');
 if(row.redirected)throw failed('film_discovery_redirect');
 if(!row.film_present)throw failed('film_discovery_unknown_film');
 let bound;
 try{bound=await one(db,`SELECT 1 AS ok FROM discovery_admission d WHERE d.film_id=? AND d.tmdb_id=? AND d.media_kind=? AND d.canonical_identity=? AND d.state='current' AND d.programme_run_id=? AND d.generation=? AND d.observation_key IS ? AND json_extract(d.payload_json,'$.discoveredAt')=? AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=? AND e.scheme=? AND e.value=? AND e.trusted=1 AND e.conflicting=0)`,[...witness.slice(0,8),film,...witness.slice(8)]);}
 catch(error){throw failed('film_discovery_unavailable',error);}
 if(!bound)throw failed('film_discovery_unproven');
 if(sameFact(row,'discovery',ms,gen,programme,proof))return result('replay',film,row);
 return result('conflict',film,row);
}

export async function attributeHistoricalDiscovery(env,input){
 onlyKeys(input,HISTORICAL_KEYS);
 const attribution=input.attribution;
 if(!attribution||typeof attribution!=='object'||Array.isArray(attribution)||attribution.proven!==true)throw failed('film_discovery_unproven');
 if(Object.keys(attribution).some(key=>key!=='proven'&&key!=='evidenceKey'))throw failed('film_discovery_unproven');
 const film=filmId(input.filmId),ms=millis(input.discoveredAtMs),evidenceKey=tokenOf(attribution.evidenceKey),proof=digest(input.proofDigest);
 const expected=await historicalDiscoveryProofDigest({filmId:film,discoveredAtMs:ms,evidenceKey});
 if(proof!==expected)throw failed('film_discovery_unproven');
 const db=database(env);
 await requireReady(db);
 const {changed,row}=await apply(db,
  `UPDATE film SET discovered_at_ms=?, discovery_source='historical', discovery_generation=NULL, discovery_programme_run_id=NULL, discovery_proof_digest=?
   WHERE id=? AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=film.id)
   AND ${FILM_AUTHORITY_SQL}
   AND (NOT (${PROVEN_TUPLE}) OR discovered_at_ms > ?)`,
  [ms,proof,film,ms],film);
 if(changed===1)return result('written',film,row);
 await filmAuthority(db);
 if(row.redirected)throw failed('film_discovery_redirect');
 if(!row.film_present)throw failed('film_discovery_unknown_film');
 if(sameFact(row,'historical',ms,null,null,proof))return result('replay',film,row);
 return result('kept',film,row);
}

function pageRow(row){
 // A row that does not have the reader's exact shape is a malformed answer, not a page. No coercion: the key is a real safe integer,
 // the id is one the reader's own cursor validator accepts, and the state agrees with the key (unknown iff 0, proven iff above 0).
 const malformed=()=>failed('film_discovery_unavailable');
 if(!row||typeof row!=='object')throw malformed();
 const {film_id:id,discovered_ms:key,state}=row;
 if(typeof id!=='string'||!FILM_ID.test(id)||id.length>200)throw malformed();
 if(typeof key!=='number'||!Number.isSafeInteger(key)||key<0)throw malformed();
 if(state!=='proven'&&state!=='unknown')throw malformed();
 if((state==='unknown')!==(key===0))throw malformed();
 return {filmId:id,discoveredMs:key,state};
}

// The reader's own storage boundary (AIR-942). A missing binding, a thrown read, a failed envelope or a result that is not an array is
// film_discovery_unavailable and is never an empty page; only a genuinely absent or partial schema is film_discovery_schema.
function readerDatabase(env){
 const db=database(env);
 if(!db||typeof db.prepare!=='function')throw failed('film_discovery_unavailable');
 return db;
}
async function readRows(db,sql,params=[]){
 let answer;
 try{answer=await db.prepare(sql).bind(...params).all();}
 catch(error){throw failed('film_discovery_unavailable',error);}
 if(!answer||typeof answer!=='object'||answer.success===false||!Array.isArray(answer.results))throw failed('film_discovery_unavailable');
 return answer.results;
}
async function requireReaderReady(db){
 const columns=await readRows(db,"SELECT name FROM pragma_table_info('film')");
 if(columns.some(row=>!row||typeof row.name!=='string'))throw failed('film_discovery_unavailable');
 const names=new Set(columns.map(row=>row.name));
 if(!COLUMNS.every(name=>names.has(name)))throw failed('film_discovery_schema');
 const index=await readRows(db,"SELECT 1 AS present FROM sqlite_master WHERE type='index' AND name='film_discovery_order'");
 if(index.some(row=>!row||Number(row.present)!==1))throw failed('film_discovery_unavailable');
 if(index.length===0)throw failed('film_discovery_schema');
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
 const db=readerDatabase(env);
 await requireReaderReady(db);
 const rows=[];
 if(cursor){
  const same=await readRows(db,discoveryOrderSql('same'),[cursor.discoveredMs,cursor.filmId,limit]);
  for(const row of same)rows.push(pageRow(row));
 }
 if(rows.length<limit){
  const older=cursor
   ?await readRows(db,discoveryOrderSql('older'),[cursor.discoveredMs,limit-rows.length])
   :await readRows(db,discoveryOrderSql('first'),[limit]);
  for(const row of older)rows.push(pageRow(row));
 }
 return {rows};
}
