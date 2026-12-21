// AIR-714 / AIR-716 / ADR 0230. The publication index, its schema probe and the leftover new-mode writer. A proven absence
// (none of the 0057 objects, no pub_mode column, the three carriers present) is inert, including after the AIR-800 DROP
// (migration 0087, version 87). Anything partial, mis-shaped or unreadable is a fault, never "absent". AIR-799: live
// admission is retired after C2. publicationAdmits and discoveryNewMode are always false; a leftover EVENTS_PUBLICATION
// value selects no events/pub routing. commitPublishedPayload remains only for an already-stamped pub:2 leftover identity.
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
 const pubModesMissing=PUB_MODE_TABLES.every(name=>pubMode(row,name)==='missing');
 const objectsGone=!row.table_sql&&!row.index_sql&&PUBLICATION_TRIGGERS.every(name=>!row[name+'_sql']);
 // AIR-800: a complete DROP (version 87, or any later version with zero reserved 0057 objects) is the same
 // proven absence as a database that never installed 0057. A partial drop stays invalid.
 if(reserved===0&&carriersAreTables&&pubModesMissing&&objectsGone)return 'absent';
 if(version<PUBLICATION_SCHEMA_VERSION)return 'invalid';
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

// AIR-716 grammar, kept so a leftover Cloudflare value can be shown and a dormant drain pin can be checked.
// AIR-799: the flag admits nothing. `publicationAdmits` / `discoveryNewMode` / `admittedPubMode` are inert.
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
export function publicationAdmits(){return false;}
export async function admittedPubMode(){return null;}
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
export function discoveryNewMode(){return false;}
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

// AIR-797 / ADR 0240 decision 10: the merged two-stream GET (`readMergedEventPage`, the `{s,l}` cursor,
// `events/items/` listing and the R2 payload GET) is retired. AIR-799: new admission never writes
// `event_publication` or `events/pub/`; leftover rows and objects are evidence. GET /api/events is D1-only.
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
function monitorAdmission(){
 return 'off';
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
