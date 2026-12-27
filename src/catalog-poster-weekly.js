// AIR-816: the weekly poster retry (ADR 0179) is retired. What is left is the pure reader of its stored checkpoint `epg/catalog-poster-weekly.json`, used by the Events owed census
// (src/events-owed-census.js) to report a poster Event that was never delivered. Nothing writes the object any more and the Worker bundle does not include this module; the object itself is kept.
export const CHECKPOINT_KEY='epg/catalog-poster-weekly.json';
export const SCHEMA_VERSION=1;
export const OUTBOX_MAX=8;
const STATUSES=['running','pending','completed','failed'];

const isTime=value=>typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value));

// ---- Checkpoint validity (ADR 0179, "Validity"): a record that fails its status's rule is `null`, never trusted ----
function parseOutboxEntry(entry){
 if(!entry||typeof entry!=='object'||Array.isArray(entry))return null;
 if(typeof entry.id!=='string'||!entry.id||entry.id.length>120||!isTime(entry.at))return null;
 if(!entry.payload||typeof entry.payload!=='object'||Array.isArray(entry.payload))return null;
 if(entry.deliveredAt!==null&&!isTime(entry.deliveredAt))return null;
 return {id:entry.id,at:entry.at,payload:entry.payload,deliveredAt:entry.deliveredAt,...(Number(entry.pub)===2?{pub:2}:{})};
}
export function parseCheckpoint(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||raw.schemaVersion!==SCHEMA_VERSION)return null;
 if(!isTime(raw.weekStart)||typeof raw.runId!=='string'||!raw.runId||raw.runId.length>120||!STATUSES.includes(raw.status))return null;
 if(!Array.isArray(raw.outbox)||raw.outbox.length>OUTBOX_MAX)return null;
 const outbox=[];
 for(const entry of raw.outbox){const parsed=parseOutboxEntry(entry);if(!parsed)return null;outbox.push(parsed);}
 if(raw.status==='completed'&&!isTime(raw.lastCompletedAt))return null;
 if(raw.status==='pending'&&(!isTime(raw.nextRetryAt)||!isTime(raw.lastAttemptAt)))return null;
 if((raw.status==='running'||raw.status==='failed')&&!isTime(raw.lastAttemptAt))return null;
 for(const field of ['lastScheduledAt','lastAttemptAt','lastCompletedAt','nextRetryAt'])if(raw[field]!=null&&!isTime(raw[field]))return null;
 if(raw.cursor!=null&&(typeof raw.cursor!=='string'||raw.cursor.length>200))return null;
 if(!Number.isInteger(raw.retryAttempts)||raw.retryAttempts<0||raw.retryAttempts>1000)return null;
 const rateLimitStreak=raw.rateLimitStreak==null?0:raw.rateLimitStreak;
 if(!Number.isInteger(rateLimitStreak)||rateLimitStreak<0||rateLimitStreak>1000)return null;
 const summary=raw.summary==null?null:raw.summary;
 if(summary!==null&&(typeof summary!=='object'||Array.isArray(summary)))return null;
 return {schemaVersion:SCHEMA_VERSION,runId:raw.runId,weekStart:raw.weekStart,status:raw.status,lastScheduledAt:raw.lastScheduledAt??null,lastAttemptAt:raw.lastAttemptAt??null,lastCompletedAt:raw.lastCompletedAt??null,cursor:raw.cursor??null,nextRetryAt:raw.nextRetryAt??null,retryAttempts:raw.retryAttempts,rateLimitStreak,deferredReported:raw.deferredReported===true,summary,outbox};
}
export function undelivered(checkpoint){return (checkpoint?.outbox||[]).filter(entry=>entry.deliveredAt===null);}
