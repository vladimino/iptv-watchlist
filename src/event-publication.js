// AIR-714 / AIR-716 / ADR 0230. The publication index, its schema probe and the shared new-mode writer. A proven absence
// (version below 57, the three carriers present, none of the new objects, no pub_mode column) is inert. Anything partial,
// mis-shaped or unreadable is a fault, never "absent". The admission flag defaults off: a record with no mode stays on the legacy key.
export const PUBLICATION_SCHEMA_VERSION=57;
export const PUBLICATION_TABLE='event_publication';
export const PUB_MODE_TABLES=Object.freeze(['letterboxd_slot','canonical_producer_outcome','catalog_enrichment_tick']);
export const PUBLICATION_TRIGGERS=Object.freeze([
 'event_publication_insert_conflict','event_publication_no_update','event_publication_no_delete',
 'letterboxd_slot_pub_mode_frozen','pub_mode_frozen_producer_outcome','catalog_enrichment_tick_pub_mode_frozen',
]);
const publicationNorm=sql=>String(sql??'').replace(/\s+/g,' ').trim();
// The text SQLite stores for the objects 0057 creates. The probe accepts only these definitions, the whole table included.
export const PUBLICATION_TABLE_SQL=publicationNorm(`CREATE TABLE event_publication (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 120 AND id NOT GLOB '*[^a-zA-Z0-9_.:-]*'),
 type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 40 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_]*'),
 occurred_at TEXT NOT NULL CHECK (
  length(occurred_at) = 24
  AND substr(occurred_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(occurred_at, 11, 1) = 'T'
  AND substr(occurred_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(occurred_at, 20, 1) = '.'
  AND substr(occurred_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(occurred_at, 24, 1) = 'Z'
 ),
 published_at TEXT NOT NULL CHECK (
  length(published_at) = 24
  AND substr(published_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(published_at, 11, 1) = 'T'
  AND substr(published_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(published_at, 20, 1) = '.'
  AND substr(published_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(published_at, 24, 1) = 'Z'
 ),
 payload_key TEXT NOT NULL CHECK (payload_key GLOB 'events/pub/*.json' AND length(payload_key) BETWEEN 16 AND 180)
) STRICT`);
export const PUBLICATION_INDEX_SQL=publicationNorm('CREATE INDEX event_publication_by_type ON event_publication (type, seq)');
export const PUBLICATION_TRIGGER_SQL=Object.freeze({
 event_publication_insert_conflict:publicationNorm(`CREATE TRIGGER event_publication_insert_conflict BEFORE INSERT ON event_publication FOR EACH ROW BEGIN SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_publication WHERE id = NEW.id); SELECT RAISE(ABORT, 'event_publication_seq_taken') WHERE NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM event_publication WHERE seq = NEW.seq); END`),
 event_publication_no_update:publicationNorm(`CREATE TRIGGER event_publication_no_update BEFORE UPDATE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_immutable'); END`),
 event_publication_no_delete:publicationNorm(`CREATE TRIGGER event_publication_no_delete BEFORE DELETE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_no_delete'); END`),
 letterboxd_slot_pub_mode_frozen:publicationNorm(`CREATE TRIGGER letterboxd_slot_pub_mode_frozen BEFORE UPDATE OF pub_mode ON letterboxd_slot FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'letterboxd_slot_pub_mode'); END`),
 pub_mode_frozen_producer_outcome:publicationNorm(`CREATE TRIGGER pub_mode_frozen_producer_outcome BEFORE UPDATE OF pub_mode ON canonical_producer_outcome FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'canonical_producer_outcome_pub_mode'); END`),
 catalog_enrichment_tick_pub_mode_frozen:publicationNorm(`CREATE TRIGGER catalog_enrichment_tick_pub_mode_frozen BEFORE UPDATE OF pub_mode ON catalog_enrichment_tick FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_tick_pub_mode'); END`),
});
const PUB_MODE_SQL='pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)';

function publicationFault(code){const error=new Error(code);error.code=code;return error;}

const PUBLICATION_RESERVED=[PUBLICATION_TABLE,'event_publication_by_type',...PUBLICATION_TRIGGERS];
const triggerSelects=PUBLICATION_TRIGGERS.map(name=>
 "(SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_sql,"
 +"(SELECT tbl_name FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_table").join(',');
const carrierSelects=PUB_MODE_TABLES.map(name=>
 "(SELECT type FROM sqlite_master WHERE name='"+name+"') AS "+name+"_kind,"
 +"(SELECT COUNT(*) FROM pragma_table_info('"+name+"')) AS "+name+"_cols,"
 +"(SELECT type FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_type,"
 +"(SELECT \"notnull\" FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_notnull,"
 +"(SELECT dflt_value FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_default,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='"+name+"') AS "+name+"_sql").join(',');
// `reserved` counts every sqlite_master row of a reserved name, whatever its type or the table it sits on. A view or an index of
// that name is therefore not an absence.
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+PUBLICATION_RESERVED.map(name=>"'"+name+"'").join(',')+")) AS reserved,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_publication') AS table_sql,"
 +"(SELECT sql FROM sqlite_master WHERE type='index' AND name='event_publication_by_type' AND tbl_name='event_publication') AS index_sql,"
 +triggerSelects+","+carrierSelects;

// The column clause must be exactly the nullable check, and what follows it in the stored CREATE must be the next column or the
// end of the table. A DEFAULT, including DEFAULT 2, is a different column.
function pubModeClause(sql){
 const text=publicationNorm(sql),at=text.indexOf(PUB_MODE_SQL);
 if(at<0)return false;
 const rest=text.slice(at+PUB_MODE_SQL.length).replace(/^\s+/,'');
 return rest.startsWith(',')||rest.startsWith(')');
}
function pubMode(row,name){
 const type=row[name+'_pub_type'],notNull=row[name+'_pub_notnull'],dflt=row[name+'_pub_default'];
 if((type==null||type===undefined)&&(notNull==null||notNull===undefined)&&(dflt==null||dflt===undefined))return 'missing';
 const bare=dflt==null||dflt===undefined;
 return row[name+'_kind']==='table'&&type==='INTEGER'&&Number(notNull)===0&&bare&&pubModeClause(row[name+'_sql'])?'ok':'wrong';
}

export function publicationSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||row.version===null||!Number.isInteger(Number(row.version)))return 'invalid';
 if(!Number.isInteger(Number(row.reserved)))return 'invalid';
 const version=Number(row.version),reserved=Number(row.reserved);
 const carriersAreTables=PUB_MODE_TABLES.every(name=>row[name+'_kind']==='table'&&Number(row[name+'_cols'])>0);
 if(version<PUBLICATION_SCHEMA_VERSION)return reserved===0&&carriersAreTables&&PUB_MODE_TABLES.every(name=>pubMode(row,name)==='missing')?'absent':'invalid';
 if(reserved!==PUBLICATION_RESERVED.length||!carriersAreTables)return 'invalid';
 if(publicationNorm(row.table_sql)!==PUBLICATION_TABLE_SQL||publicationNorm(row.index_sql)!==PUBLICATION_INDEX_SQL)return 'invalid';
 for(const name of PUBLICATION_TRIGGERS){
  if(publicationNorm(row[name+'_sql'])!==PUBLICATION_TRIGGER_SQL[name]||row[name+'_table']!==(name.startsWith('event_publication')?'event_publication':name.startsWith('letterboxd')?'letterboxd_slot':name.startsWith('pub_mode_frozen_producer')?'canonical_producer_outcome':'catalog_enrichment_tick'))return 'invalid';
 }
 if(PUB_MODE_TABLES.some(name=>pubMode(row,name)!=='ok'))return 'invalid';
 return 'active';
}

export async function readPublicationSchema(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw publicationFault('event_publication_schema_unreadable');}
 const verdict=publicationSchemaVerdict(row);
 if(verdict==='invalid')throw publicationFault('event_publication_schema_invalid');
 return verdict;
}

// occurred_at is the event's own time, normalised to the 24-character millisecond form the column stores. Seconds-only UTC
// (`…T13:00:00Z`, what some writers emit) becomes `…T13:00:00.000Z`. Anything else inserts no row. published_at is the database
// clock of this statement, raised to the current head so it never sorts behind an earlier seq.
const OCCURRED="CASE"
 +" WHEN length(?)=24 AND substr(?,20,1)='.' AND substr(?,-1)='Z' THEN ?"
 +" WHEN length(?)=20 AND substr(?,-1)='Z' THEN substr(?,1,19)||'.000Z'"
 +" ELSE NULL END";
export const PUBLICATION_INSERT="INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) "
 +"SELECT id, type, occurred_at, max(strftime('%Y-%m-%dT%H:%M:%fZ','now'), coalesce((SELECT published_at FROM event_publication ORDER BY seq DESC LIMIT 1), strftime('%Y-%m-%dT%H:%M:%fZ','now'))), payload_key "
 +"FROM (SELECT ? AS id, ? AS type, "+OCCURRED+" AS occurred_at, ? AS payload_key) "
 +"WHERE occurred_at IS NOT NULL ON CONFLICT(id) DO NOTHING";
export const PUBLICATION_READBACK="SELECT seq, id, type, occurred_at, published_at, payload_key FROM event_publication WHERE id=?";

// The row read back is the only proof of publication. There is no caller clock: published_at is the database statement time.
function publishedOccurred(value){
 const text=String(value??'');
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text))return text;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text))return text.slice(0,19)+'.000Z';
 return null;
}
function publicationMatches(row,{id,type,occurredAt,payloadKey}){
 const occurred=publishedOccurred(occurredAt);
 return !!row&&String(row.id)===String(id)&&String(row.type)===String(type)&&row.payload_key===payloadKey&&row.occurred_at===occurred;
}
export async function readPublicationRow(env,id){
 let row;
 try{row=await env.DB.prepare(PUBLICATION_READBACK).bind(id).first();}
 catch{throw publicationFault('event_publication_unavailable');}
 return row??null;
}
export async function recordPublication(env,{id,type,occurredAt,payloadKey}){
 const occurred=[occurredAt,occurredAt,occurredAt,occurredAt,occurredAt,occurredAt,occurredAt];
 await env.DB.prepare(PUBLICATION_INSERT).bind(id,type,...occurred,payloadKey).run();
 const row=await readPublicationRow(env,id);
 if(!row)throw publicationFault('event_publication_not_read_back');
 if(!publicationMatches(row,{id,type,occurredAt,payloadKey}))throw publicationFault('event_publication_identity');
 return row;
}
export function payloadAgrees(stored,event){
 return !!stored&&String(stored.id)===String(event?.id)&&String(stored.type)===String(event?.type)&&Number(stored.pub)===2&&publishedOccurred(stored.at)!==null&&publishedOccurred(stored.at)===publishedOccurred(event?.at);
}
export async function publicationReady(env,event){
 if(Number(event?.pub)!==2)return true;
 const payloadKey=eventObjectKey(event);
 if(!payloadKey)return false;
 const row=await readPublicationRow(env,event.id);
 return publicationMatches(row,{id:event.id,type:event.type,occurredAt:event.at,payloadKey});
}
// Decide before any put. A missing row with a matching payload is the pre-index recovery. A conflicting row or payload refuses and writes nothing.
export async function acceptPublication(env,event,stored,{allowReplace=false,replaceIf=null}={}){
 if(Number(event?.pub)!==2)return {action:'legacy'};
 const payloadKey=eventObjectKey(event);
 if(!payloadKey||!publishedOccurred(event?.at))throw publicationFault('event_publication_identity');
 const row=env?.DB?await readPublicationRow(env,event.id):null;
 if(stored){
  const sameId=String(stored.id)===String(event.id)&&String(stored.type)===String(event.type)&&Number(stored.pub)===2;
  if(!sameId||!publishedOccurred(stored.at))throw publicationFault('event_publication_identity');
  if(row&&!publicationMatches(row,{id:stored.id,type:stored.type,occurredAt:stored.at,payloadKey}))throw publicationFault('event_publication_identity');
  if(replaceIf&&replaceIf(stored))return {action:'replace',occurredAt:stored.at,payloadKey};
  if(publishedOccurred(stored.at)!==publishedOccurred(event.at)&&event.type!=='discovery')throw publicationFault('event_publication_identity');
  return {action:row?'exists':'index',occurredAt:stored.at,payloadKey};
 }
 if(row)throw publicationFault('event_publication_identity');
 return {action:'create',occurredAt:event.at,payloadKey};
}
export async function commitPublishedPayload(env,event,{allowReplace=false,replaceIf=null}={}){
 const key=eventObjectKey(event);
 if(!key)throw publicationFault('event_publication_identity');
 const object=await env.BUCKET.get(key);
 let stored=null;
 if(object){try{stored=await object.json();}catch{throw publicationFault('event_payload_unreadable');}}
 const decision=await acceptPublication(env,event,stored,{allowReplace,replaceIf});
 if(decision.action==='exists')return 'exists';
 if(decision.action==='index'){await recordPublication(env,{id:String(stored.id),type:String(stored.type),occurredAt:stored.at,payloadKey:key});return 'exists';}
 if(decision.action==='replace'){
  const next={...event,at:stored.at,pub:2};
  const replaced=await env.BUCKET.put(key,JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:object.etag}});
  if(replaced===null)throw publicationFault('event_publication_identity');
  await recordPublication(env,{id:String(stored.id),type:String(stored.type),occurredAt:stored.at,payloadKey:key});
  return 'written';
 }
 const saved=await env.BUCKET.put(key,JSON.stringify({...event,pub:2}),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}});
 if(saved===null)throw publicationFault('event_publication_identity');
 await recordPublication(env,{id:String(event.id),type:String(event.type),occurredAt:event.at,payloadKey:key});
 return 'written';
}

// AIR-716. `EVENTS_PUBLICATION` admits every type except Discovery. Discovery's mode is the append-only hour-interval list in the
// same value (`on:YYYYMMDDTHH-YYYYMMDDTHH,YYYYMMDDTHH-` or `off:` with the same list). Absent, empty and `off` admit nothing.
// A value that is not that grammar throws: callers fail closed and do not guess a key family.
const HOUR_KEY=/^\d{8}T\d{2}$/;
export function publicationConfig(env){
 const raw=env?.EVENTS_PUBLICATION;
 if(raw===undefined||raw===null||raw===''||raw==='off')return {admit:false,intervals:[]};
 if(raw==='on')return {admit:true,intervals:[]};
 if(typeof raw!=='string')throw publicationFault('event_publication_config_invalid');
 const head=/^(on|off):(.*)$/.exec(raw);
 if(!head||!head[2])throw publicationFault('event_publication_config_invalid');
 const intervals=[];
 for(const part of head[2].split(',')){
  const match=/^(\d{8}T\d{2})-(\d{8}T\d{2})?$/.exec(part);
  if(!match||!HOUR_KEY.test(match[1])||(match[2]&&!HOUR_KEY.test(match[2])))throw publicationFault('event_publication_config_invalid');
  const from=match[1],until=match[2]||null;
  if(until&&until<=from)throw publicationFault('event_publication_config_invalid');
  const previous=intervals[intervals.length-1];
  if(previous&&(previous.until==null||from<previous.until))throw publicationFault('event_publication_config_invalid');
  intervals.push({from,until});
 }
 return {admit:head[1]==='on',intervals};
}
export function publicationAdmits(env){return publicationConfig(env).admit;}
export async function admittedPubMode(env){
 if(!publicationAdmits(env))return null;
 const schema=await readPublicationSchema(env);
 return schema==='active'?2:null;
}
export function legacyEventKey(event){
 const at=Date.parse(event?.at);
 if(!event?.id||!Number.isFinite(at))return null;
 return 'events/items/'+String(9999999999999-at).padStart(13,'0')+'-'+event.id+'.json';
}
export function eventObjectKey(event){
 if(Number(event?.pub)===2){
  const id=String(event.id||'');
  if(!/^[\w.:-]{1,120}$/.test(id))return null;
  return 'events/pub/'+id+'.json';
 }
 return legacyEventKey(event);
}
export function discoveryHourKey(event){
 const id=String(event?.id||'');
 const hour=/^discovery-hour-[0-9A-Za-z]{1,12}-(\d{8}T\d{2})$/.exec(id);
 if(hour)return hour[1];
 // A work-episode start (`discovery-work-<generation>-<UTC second>`) follows the same hour-interval admission as the reports of its hour.
 const work=/^discovery-work-[0-9A-Za-z]{1,12}-(\d{8}T\d{2})\d{4}Z$/.exec(id);
 return work?work[1]:null;
}
export function discoveryNewMode(env,event){
 const hour=discoveryHourKey(event);
 if(!hour)return false;
 return publicationConfig(env).intervals.some(interval=>hour>=interval.from&&(interval.until==null||hour<interval.until));
}
export async function indexPublishedEvent(env,event){
 if(Number(event?.pub)!==2)return null;
 const payloadKey=eventObjectKey(event);
 if(!payloadKey)throw publicationFault('event_publication_identity');
 if(env?.BUCKET){
  const object=await env.BUCKET.get(payloadKey);
  if(!object)throw publicationFault('event_publication_identity');
  let stored;try{stored=await object.json();}catch{throw publicationFault('event_payload_unreadable');}
  if(!payloadAgrees(stored,event))throw publicationFault('event_publication_identity');
  return recordPublication(env,{id:String(stored.id),type:String(stored.type),occurredAt:stored.at,payloadKey});
 }
 return recordPublication(env,{id:String(event.id),type:String(event.type),occurredAt:event.at,payloadKey});
}

// AIR-715 / ADR 0230 decisions 4, 7 and 8. The merged read. Writers do not call this. A proven absence returns null so the caller keeps the
// legacy page. An active index never falls back to that page: a failed read is `event_publication_unavailable`, and a payload that cannot be
// read is `event_payload_unreadable` (the cursor does not pass that row). `?after` is the ascending seq catch-up and stops before a bad payload.
export const FEED_WINDOW=20,FEED_ROUNDS=4;
const LEGACY_PREFIX='events/items/';
const feedFault=(code)=>{const error=new Error(code);error.code=code;return error;};
const feedStamp=value=>{
 const text=String(value??'');
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text))return text;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text))return text.slice(0,19)+'.000Z';
 return text;
};
function compareFeed(a,b){
 if(a.time!==b.time)return a.time<b.time?1:-1;
 if(a.kind!==b.kind)return a.kind==='index'?-1:1;
 if(a.kind==='index')return b.seq-a.seq;
 return a.key<b.key?-1:a.key>b.key?1:0;
}
const safeAgainst=(item,other,otherDone)=>!other.length?otherDone:compareFeed(item,other[other.length-1])<=0;
export function encodeFeedCursor(state){
 const json=JSON.stringify({s:state.s??null,l:state.l??null});
 const bytes=new TextEncoder().encode(json);
 let binary='';
 for(const byte of bytes)binary+=String.fromCharCode(byte);
 return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
export function decodeFeedCursor(cursor){
 if(cursor==null||cursor==='')return {s:null,l:null};
 let text;
 try{
  const padded=String(cursor).replace(/-/g,'+').replace(/_/g,'/');
  const binary=atob(padded+'==='.slice((padded.length+3)%4));
  const bytes=Uint8Array.from(binary,char=>char.charCodeAt(0));
  text=new TextDecoder().decode(bytes);
 }catch{throw feedFault('invalid_cursor');}
 let parsed;
 try{parsed=JSON.parse(text);}catch{throw feedFault('invalid_cursor');}
 const seq=parsed?.s;
 const key=parsed?.l;
 if(!(seq===null||Number.isInteger(seq)&&seq>=0)||!(key===null||typeof key==='string'&&key.startsWith(LEGACY_PREFIX)&&key.length<=220)||parsed.s===undefined||parsed.l===undefined)throw feedFault('invalid_cursor');
 return {s:seq,l:key};
}
function publicationSession(env){
 const db=env?.DB;
 if(!db)throw feedFault('event_publication_unavailable');
 if(typeof db.withSession!=='function')return db;
 try{return db.withSession('first-primary');}catch{throw feedFault('event_publication_unavailable');}
}
async function selectAll(db,sql,binds=[]){
 let result;
 try{result=await db.prepare(sql).bind(...binds).all();}catch{throw feedFault('event_publication_unavailable');}
 if(!result||result.success===false||result.error||!Array.isArray(result.results))throw feedFault('event_publication_unavailable');
 return result.results;
}
async function selectHead(db){
 const rows=await selectAll(db,'SELECT MAX(seq) AS head_seq FROM event_publication');
 const seq=rows[0]?.head_seq;
 return seq==null?null:Number(seq);
}
async function fetchIndex(db,before,head){
 if(head==null)return [];
 const binds=[head],where=['seq <= ?'];
 if(before!=null){where.push('seq < ?');binds.push(before);}
 return selectAll(db,'SELECT seq, id, type, occurred_at, published_at, payload_key FROM event_publication WHERE '+where.join(' AND ')+' ORDER BY seq DESC LIMIT '+FEED_WINDOW,binds);
}
async function fetchAfter(db,after,head){
 if(head==null)return [];
 return selectAll(db,'SELECT seq, id, type, occurred_at, published_at, payload_key FROM event_publication WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT '+FEED_WINDOW,[after,head]);
}
async function indexedIds(db,ids,head){
 if(!ids.length||head==null)return new Set();
 const rows=await selectAll(db,'SELECT id FROM event_publication WHERE seq <= ? AND id IN ('+ids.map(()=>'?').join(',')+')',[head,...ids]);
 return new Set(rows.map(row=>String(row.id)));
}
async function readStoredEvent(env,key){
 try{
  const object=await env.BUCKET.get(key);
  if(!object)return null;
  const event=typeof object.json==='function'?await object.json():JSON.parse(await object.text());
  return event&&typeof event==='object'&&!Array.isArray(event)?event:null;
 }catch{return null;}
}
function indexItem(row){
 return {kind:'index',seq:Number(row.seq),id:String(row.id),type:String(row.type),time:feedStamp(row.published_at),occurredAt:String(row.occurred_at),key:String(row.payload_key)};
}
function indexedEvent(event,item){
 if(!event||String(event.id)!==item.id||String(event.type)!==item.type)return null;
 return {...event,at:item.time,occurredAt:event.at,seq:item.seq};
}
function legacyCandidate(key){
 const match=/^events\/items\/(\d{13})-([A-Za-z0-9_.:-]{1,160})\.json$/.exec(String(key||''));
 if(!match)return {kind:'legacy',key:String(key||''),id:'',time:'',unreadable:true};
 const ms=9999999999999-Number(match[1]);
 if(!Number.isFinite(ms))return {kind:'legacy',key:String(key),id:match[2],time:'',unreadable:true};
 return {kind:'legacy',key:String(key),id:match[2],time:new Date(ms).toISOString(),unreadable:false};
}
async function listLegacy(env,afterKey){
 try{
  return await env.BUCKET.list({prefix:LEGACY_PREFIX,limit:FEED_WINDOW,...(afterKey?{startAfter:afterKey}:{})});
 }catch{throw feedFault('event_publication_unavailable');}
}
function shapePage(events,shape){
 const list=events.filter(Boolean);
 if(typeof shape==='function')shape(list);
 return list;
}
async function readAfterPage(db,env,after,shape){
 const head=await selectHead(db),rows=await fetchAfter(db,after,head),events=[];
 for(const row of rows){
  const item=indexItem(row);
  const event=indexedEvent(await readStoredEvent(env,item.key),item);
  if(!event)return {events:shapePage(events,shape),cursor:null,head:{seq:head},incomplete:true};
  events.push(event);
 }
 return {events:shapePage(events,shape),cursor:null,head:{seq:head},incomplete:false};
}
export async function readRemovalPublicationRow(env,id){
 if(!env?.DB)return null;
 let verdict;
 try{verdict=await readPublicationSchema(env);}catch{return {unreadable:true};}
 if(verdict!=='active')return null;
 try{
  const result=await env.DB.prepare('SELECT id, type, occurred_at, payload_key FROM event_publication WHERE id=?').bind(id).all();
  if(!result||result.success===false||result.error||!Array.isArray(result.results))return {unreadable:true};
  return result.results[0]||null;
 }catch{return {unreadable:true};}
}
export async function recentWatchlistPayloadKeys(env){
 let verdict;
 try{verdict=await readPublicationSchema(env);}catch{return [];}
 if(verdict!=='active'||!env?.DB)return [];
 try{
  const result=await env.DB.prepare("SELECT id, type, payload_key FROM event_publication WHERE type='watchlist' ORDER BY seq DESC LIMIT 100").all();
  if(!result||result.success===false||result.error||!Array.isArray(result.results))return [];
  return result.results.filter(row=>row&&row.id!=null&&typeof row.payload_key==='string').map(row=>({id:String(row.id),type:String(row.type),payload_key:row.payload_key}));
 }catch{return [];}
}
export async function readMergedEventPage(env,{cursor=null,after=null,shape=null}={}){
 if(!env?.DB)throw feedFault('event_publication_unavailable');
 const db=publicationSession(env);
 let verdict;
 try{verdict=await readPublicationSchema({DB:db});}catch(error){
  if(error?.code==='event_publication_schema_unreadable'||error?.code==='event_publication_schema_invalid')throw feedFault('event_publication_unavailable');
  throw error;
 }
 if(verdict!=='active')return null;
 if(after!=null&&after!==''){
  if(!/^\d+$/.test(String(after))||Number(after)>Number.MAX_SAFE_INTEGER)throw feedFault('invalid_cursor');
  return readAfterPage(db,env,Number(after),shape);
 }
 const state=decodeFeedCursor(cursor);
 let indexBefore=state.s,legacyAfter=state.l,indexDone=false,legacyDone=false,extend=null;
 let indexBuf=[],legacyBuf=[],emitted=[],rounds=0;
 const head=await selectHead(db);
 const startLegacy=state.l;
 let consumedSeq=false;
 while(emitted.length<FEED_WINDOW&&rounds<FEED_ROUNDS){
  rounds++;
  if(extend==='index'||!indexBuf.length&&!indexDone){
   const rows=await fetchIndex(db,indexBefore,head);
   if(rows.length<FEED_WINDOW)indexDone=true;
   if(rows.length)indexBefore=Number(rows[rows.length-1].seq);
   const items=rows.map(indexItem);
   if(extend==='index')indexBuf.push(...items);else indexBuf=items;
   extend=null;
  }
  if(extend==='legacy'||!legacyBuf.length&&!legacyDone){
   const page=await listLegacy(env,legacyAfter);
   const objects=page?.objects||[];
   if(page?.truncated!==true)legacyDone=true;
   const items=objects.map(object=>legacyCandidate(object.key));
   if(extend==='legacy')legacyBuf.push(...items);else legacyBuf=items;
   extend=null;
  }
  let bodyGets=0,heldForBudget=false;
  for(const item of legacyBuf){
   if(!item.unreadable)continue;
   if(bodyGets>=FEED_WINDOW)break;
   const event=await readStoredEvent(env,item.key);
   bodyGets++;
   if(!event)throw feedFault('event_payload_unreadable');
   item.unreadable=false;
   item.id=event.id==null?'':String(event.id);
   item.time=feedStamp(event.at);
   item.event=event;
  }
  const known=await indexedIds(db,[...new Set(legacyBuf.map(item=>item.id).filter(id=>id))],head);
  while(emitted.length<FEED_WINDOW){
   while(legacyBuf.length&&known.has(legacyBuf[0].id)){legacyAfter=legacyBuf.shift().key;state.l=legacyAfter;}
   if(legacyBuf[0]?.unreadable)break;
   const indexHead=indexBuf[0],legacyHead=legacyBuf[0];
   if(!indexHead&&!legacyHead)break;
   const pick=!legacyHead?'index':!indexHead?'legacy':compareFeed(indexHead,legacyHead)<=0?'index':'legacy';
   const item=pick==='index'?indexHead:legacyHead;
   const other=pick==='index'?legacyBuf:indexBuf;
   const otherDone=pick==='index'?legacyDone:indexDone;
   if(!safeAgainst(item,other,otherDone))break;
   if((pick==='index'||!item.event)&&bodyGets>=FEED_WINDOW){heldForBudget=true;break;}
   if(pick==='index'){
    const event=indexedEvent(await readStoredEvent(env,item.key),item);
    if(!event)throw feedFault('event_payload_unreadable');
    bodyGets++;
    emitted.push(event);
    state.s=item.seq;
    consumedSeq=true;
    indexBuf.shift();
   }else{
    if(legacyHead.unreadable)throw feedFault('event_payload_unreadable');
    let event=legacyHead.event;
    if(!event){event=await readStoredEvent(env,legacyHead.key);bodyGets++;}
    if(!event)throw feedFault('event_payload_unreadable');
    emitted.push(event);
    legacyAfter=legacyHead.key;
    state.l=legacyHead.key;
    legacyBuf.shift();
   }
  }
  const done=!indexBuf.length&&!legacyBuf.length&&indexDone&&legacyDone;
  if(emitted.length>=FEED_WINDOW||done)break;
  if(legacyBuf[0]&&!safeAgainst(legacyBuf[0],indexBuf,indexDone)&&!indexDone){extend='index';continue;}
  if(indexBuf[0]&&!safeAgainst(indexBuf[0],legacyBuf,legacyDone)&&!legacyDone){extend='legacy';continue;}
  if(!indexBuf.length&&!indexDone){extend='index';continue;}
  if(!legacyBuf.length&&!legacyDone){extend='legacy';continue;}
  if(heldForBudget)continue;
  break;
 }
 const exhausted=!indexBuf.length&&!legacyBuf.length&&indexDone&&legacyDone;
 const advanced=consumedSeq||state.l!==startLegacy;
 if(!exhausted&&!advanced&&emitted.length<FEED_WINDOW)throw feedFault('event_publication_unavailable');
 return {events:shapePage(emitted,shape),cursor:exhausted?null:encodeFeedCursor({s:state.s,l:state.l}),head:{seq:head}};
}

// AIR-718 / ADR 0230 decision 10. The Monitor's read-only VISIBILITY fact for the publication index: readability, the head `seq` and the number of
// events still owed to it by the durable D1 outbox carriers in their ACTIVE PENDING state (a prediction row that is `quarantined` or `superseded` is
// not pending and is not counted: this is not a total of every undelivered event). It is shown, never judged (the rule of `outcomeDelivery`): no state,
// issue, alert, reminder or Telegram message reads it, and it is a publication status, not a domain outcome (a finished run stays finished while its event waits).
// Bounded: one schema probe, one head row by primary key and three counts over the pending ranges of carriers that have a pending index
// (`letterboxd_slot_event_pending`, `canonical_producer_outcome_pending`, `prediction_event_outbox_pending`). The fourth carrier, `catalog_enrichment_tick`, has
// NO pending index and an undeleted history, so this reader never queries it. Since AIR-927 its per-tick obligation is RETIRED: the catalog read hands `options.catalogTicks`
// as `{retired:true}`, the carrier is listed in `pending.retired` and is neither counted nor unknown; a legacy `{count, oldestAt}` is still read as a count, and absent or unreadable it is `unknown`. No second scan, counter or
// sweeper. It never lists or counts R2 objects, writes, repairs or retries. The carriers whose parked event lives in a run record or an R2 checkpoint (EPG and
// Watchlist runs, Started marks, Ratings runs, catalog posters, taste profile, the Discovery outbox and fault ledgers) are named in `uncounted` and are NOT
// counted: the answer is a known lower bound, `partial: true`, never a claim that nothing is owed. A carrier whose count cannot be read, or whose aggregate is
// malformed, is `unknown`, so a number is never invented for it. Facts are typed codes and counts, never payloads, ids or keys.
export const PUBLICATION_UNCOUNTED_CARRIERS=Object.freeze(['run_record_events','started_mark','catalog_posters','taste_profile','discovery_outbox_and_ledgers']);
const PENDING_CARRIERS=Object.freeze([
 ['letterboxd_slot_event',"SELECT COUNT(*) AS n, MIN(e.at) AS oldest FROM letterboxd_slot_event e JOIN letterboxd_slot s ON s.slot_key=e.slot_key WHERE e.status='pending' AND s.pub_mode=2"],
 ['canonical_producer_outcome',"SELECT COUNT(*) AS n, MIN(at) AS oldest FROM canonical_producer_outcome WHERE state='pending' AND pub_mode=2"],
 ['prediction_event_outbox',"SELECT COUNT(*) AS n, MIN(since) AS oldest FROM prediction_event_outbox WHERE state='pending' AND journal_key LIKE 'events/pub/%'"],
]);
export const PUBLICATION_MONITOR_SQL=Object.freeze(Object.fromEntries(PENDING_CARRIERS));
export const PUBLICATION_CARRIER_NAMES=Object.freeze(['letterboxd_slot_event','canonical_producer_outcome','catalog_enrichment_tick','prediction_event_outbox']);
const monitorTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(Date.parse(value)).toISOString():null;
// Only a non-negative integer number or a non-blank digit string is a count. `Number(null)`, `Number([])`, `Number(' ')` and `Number(false)` are 0 and must never become a known zero.
const validCount=value=>(typeof value==='number'&&Number.isInteger(value)&&value>=0)||(typeof value==='string'&&/^\d+$/.test(value.trim()));
function monitorAdmission(env){
 try{const config=publicationConfig(env);return config.admit?'on':'off';}catch{return 'invalid';}
}
export async function readPublicationMonitorFacts(env,{catalogTicks=undefined}={}){
 const admission=monitorAdmission(env);
 if(!env?.DB)return {active:null,readable:false,reason:'event_publication_no_database',admission};
 let schema;
 try{schema=await readPublicationSchema(env);}catch(error){return {active:null,readable:false,reason:error?.code||'event_publication_schema_unreadable',admission};}
 if(schema==='absent')return {active:false,readable:true,admission,head:null,pending:null,partial:false,uncounted:[]};
 let head;
 try{head=await env.DB.prepare("SELECT seq, published_at FROM event_publication ORDER BY seq DESC LIMIT 1").first();}
 catch{return {active:true,readable:false,reason:'event_publication_head_unreadable',admission};}
 if(head&&!validCount(head.seq))return {active:true,readable:false,reason:'event_publication_head_unreadable',admission};
 const counted=await Promise.all(PENDING_CARRIERS.map(async([name,statement])=>{
  try{const row=await env.DB.prepare(statement).first();return validCount(row?.n)?{name,count:Number(row.n),oldestAt:monitorTime(row.oldest)}:{name,count:null,oldestAt:null};}
  catch{return {name,count:null,oldestAt:null};}
 }));
 // AIR-927: the tick carrier is RETIRED when the catalog read says so: it is neither counted nor unknown, it is named in `pending.retired` so it can never read as a delivered zero.
 const retired=catalogTicks&&typeof catalogTicks==='object'&&catalogTicks.retired===true;
 if(!retired)counted.push(catalogTicks&&typeof catalogTicks==='object'&&validCount(catalogTicks.count)
  ?{name:'catalog_enrichment_tick',count:Number(catalogTicks.count),oldestAt:monitorTime(catalogTicks.oldestAt)}
  :{name:'catalog_enrichment_tick',count:null,oldestAt:null});
 counted.sort((a,b)=>PUBLICATION_CARRIER_NAMES.indexOf(a.name)-PUBLICATION_CARRIER_NAMES.indexOf(b.name));
 const known=counted.filter(item=>item.count!==null),unknown=counted.filter(item=>item.count===null).map(item=>item.name);
 const oldest=known.filter(item=>item.count>0&&item.oldestAt).map(item=>item.oldestAt).sort()[0]||null;
 return {active:true,readable:true,admission,
  head:head?{seq:Number(head.seq),publishedAt:monitorTime(head.published_at)}:{seq:0,publishedAt:null},
  pending:{known:known.reduce((sum,item)=>sum+item.count,0),oldestAt:oldest,byCarrier:Object.fromEntries(known.map(item=>[item.name,item.count])),unknown,...(retired?{retired:['catalog_enrichment_tick']}:{})},
  // `partial` is always true while an uncounted carrier exists: `pending.known` is then a lower bound, not the whole debt.
  partial:true,uncounted:[...PUBLICATION_UNCOUNTED_CARRIERS]};
}
