// EPG Channel authority (schema v32, migrations/0032_epg_channel_authority.sql, ADR 0187). Since AIR-562 the Worker bundles this module for the owner-only
// Channel admin (src/admin/channels.js). Since AIR-564 the scan path reads it through materializePolicies, unconditionally (AIR-565, ADR 0198: the EPG_CHANNEL_POLICY switch is retired). Tests load it as an ES module.
//
// Effective policy of a channel:  owner policy override > owner category policy > provider category policy > 'known_only'.  It is derived here and never stored.
//  - a channel without an override takes the policy of the category the owner assigned to it, else of the category the provider (M3U) classified it into;
//  - the owner category is a separate, durable field: an import never writes or resets it;
//  - a channel with no category at all (not classified, or registered from XMLTV alone), and an id the snapshot does not know, are `known_only`;
//  - an unavailable, absent, torn or incomplete snapshot is reported explicitly (`ok:false` with a reason) and its lookup answers `known_only` with
//    `degraded:true`. It never answers `discover`: a missing authority must not widen what Discovery may admit.
// A scan reads ONE snapshot (one table-existence query plus four data queries, however many channels) and then looks policies up in memory. There is no per-channel D1 read.
// An import never deletes a channel for being missing from the source: it is kept, without its provider category (so `known_only` unless the owner decided
// otherwise) and reported as not listed (`listed:false`), for a later admin diff. A channel may be registered from XMLTV alone (no provider id).
// Writes are compare-and-swap on the single snapshot revision inside one batch; a fence statement aborts the whole batch when the swap changed nothing.
// Channel identity is the XMLTV id, never the channel name; the provider id normalizes to it: `tvg_1259` is `ch1259`, `tvg_1` is `ch001`.

export const POLICIES=Object.freeze(['deny_all','discover','known_only']);
export const DEFAULT_POLICY='known_only';
export const MAX_CHANNELS=4000;
export const MAX_CATEGORIES=100;
export const IMPORT_ERROR_CAP=50;
const CHANNEL_CHUNK=14;
const FENCE_SQL='UPDATE epg_channel_cas SET ok=changes() WHERE id=1';
const TABLES=['epg_channel_revision','epg_channel_cas','epg_channel_category','epg_channel'];
const MARKER_SQL='SELECT revision, source_sha256, plan_sha256, import_revision, category_count, channel_count FROM epg_channel_revision WHERE id=1';
const CATEGORY_SQL='SELECT category_key, name, policy, position, revision FROM epg_channel_category ORDER BY position, category_key';
const CHANNEL_SQL='SELECT channel_id, source_id, origin, name, category_key, override_policy, override_note, override_at, owner_category_key, owner_category_note, owner_category_at, revision, last_seen_revision FROM epg_channel ORDER BY channel_id';

function database(source){return source&&typeof source.prepare==='function'?source:source?.DB;}
async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
const isPolicy=value=>POLICIES.includes(value);
const isSha=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);

// ---- identity -------------------------------------------------------------------------------------------------------------------------------------
// `tvg_<digits>` -> `ch<digits padded to three>`. Anything else is a source error: the id is never guessed and never matched by channel name.
export function normalizeProviderId(sourceId){
 const match=/^tvg_(\d{1,6})$/.exec(typeof sourceId==='string'?sourceId.trim():'');
 if(!match)return {ok:false,code:'invalid_source_id'};
 if(match[1].length>1&&match[1].startsWith('0'))return {ok:false,code:'invalid_source_id'};
 return {ok:true,channelId:'ch'+match[1].padStart(3,'0')};
}
export const isChannelId=value=>typeof value==='string'&&/^ch\d{3,6}$/.test(value);
export function categoryKeyOf(name){return typeof name==='string'?name.normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase():'';}

// ---- import plan (pure) ---------------------------------------------------------------------------------------------------------------------------
// groups: [{name, policy}] in provider order. entries: [{sourceId, name, group}] from the M3U. xmltvChannels: [{channelId, name}] from XMLTV; one whose id
// no M3U entry normalizes to is registered without a provider id (origin 'xmltv', unclassified). A conflict or duplicate is a source error and refuses the whole
// plan (nothing partial). An entry without a group is stored unclassified. A group an entry names but `groups` does not declare is an error.
export function planImport({groups,entries,xmltvChannels=[]}){
 const errors=[];const add=(code,detail)=>{if(errors.length<IMPORT_ERROR_CAP)errors.push({code,...detail});};
 if(!Array.isArray(groups)||!Array.isArray(entries)||!Array.isArray(xmltvChannels))return {ok:false,errors:[{code:'invalid_input'}]};
 if(groups.length>MAX_CATEGORIES)add('too_many_categories',{count:groups.length});
 if(entries.length+xmltvChannels.length>MAX_CHANNELS)add('too_many_channels',{count:entries.length+xmltvChannels.length});
 const categories=new Map();
 groups.forEach((group,position)=>{
  const key=categoryKeyOf(group?.name);
  if(!key)return add('invalid_category',{position});
  if(!isPolicy(group.policy))return add('invalid_policy',{category:key});
  if(categories.has(key))return add('duplicate_category',{category:key});
  categories.set(key,{categoryKey:key,name:group.name.normalize('NFC').trim().replace(/\s+/g,' '),policy:group.policy,position});
 });
 const channels=new Map();const sourceIds=new Set();
 entries.forEach((entry,index)=>{
  const id=normalizeProviderId(entry?.sourceId);
  if(!id.ok)return add(id.code,{index});
  const sourceId=entry.sourceId.trim();
  if(channels.has(id.channelId)||sourceIds.has(sourceId))return add('duplicate_channel_id',{channelId:id.channelId});
  const key=entry.group==null||entry.group===''?null:categoryKeyOf(entry.group);
  if(key!==null&&!categories.has(key))return add('unknown_category',{channelId:id.channelId});
  sourceIds.add(sourceId);
  channels.set(id.channelId,{channelId:id.channelId,sourceId,origin:'m3u',name:typeof entry.name==='string'?entry.name:null,categoryKey:key});
 });
 const xmltvIds=new Set();
 xmltvChannels.forEach((entry,index)=>{
  if(!isChannelId(entry?.channelId))return add('invalid_channel_id',{index});
  if(xmltvIds.has(entry.channelId))return add('duplicate_channel_id',{channelId:entry.channelId});
  xmltvIds.add(entry.channelId);
  if(!channels.has(entry.channelId))channels.set(entry.channelId,{channelId:entry.channelId,sourceId:null,origin:'xmltv',name:typeof entry.name==='string'?entry.name:null,categoryKey:null});
 });
 if(errors.length)return {ok:false,errors};
 return {ok:true,categories:[...categories.values()],channels:[...channels.values()]};
}

// ---- snapshot -------------------------------------------------------------------------------------------------------------------------------------
function lookupOf(categories,channels,degraded){
 return {
  degraded,
  policyFor(channelId){
   if(degraded)return {policy:DEFAULT_POLICY,basis:'unavailable',degraded:true};
   const channel=channels.get(channelId);
   if(!channel)return {policy:DEFAULT_POLICY,basis:'unknown',degraded:false};
   if(channel.overridePolicy)return {policy:channel.overridePolicy,basis:'override',degraded:false};
   const owned=channel.ownerCategoryKey===null?null:categories.get(channel.ownerCategoryKey);
   if(owned)return {policy:owned.policy,basis:'owner_category',degraded:false};
   const category=channel.categoryKey===null?null:categories.get(channel.categoryKey);
   return category?{policy:category.policy,basis:'category',degraded:false}:{policy:DEFAULT_POLICY,basis:'unclassified',degraded:false};
  },
 };
}
const failure=reason=>({ok:false,reason,lookup:lookupOf(new Map(),new Map(),true)});

function build(marker,categoryRows,channelRows){
 const revision=Number(marker.revision);
 if(!Number.isInteger(revision)||revision<0)return null;
 if(categoryRows.length!==Number(marker.category_count)||channelRows.length!==Number(marker.channel_count))return null;
 const importRevision=Number(marker.import_revision);
 if(!Number.isInteger(importRevision)||importRevision<0||importRevision>revision)return null;
 if(revision===0&&(categoryRows.length||channelRows.length))return null;
 const categories=new Map();
 for(const row of categoryRows){
  if(!isPolicy(row.policy)||!(Number(row.revision)>=1&&Number(row.revision)<=revision))return null;
  categories.set(row.category_key,{categoryKey:row.category_key,name:row.name,policy:row.policy,position:Number(row.position)});
 }
 const channels=new Map();
 for(const row of channelRows){
  if(!(Number(row.revision)>=1&&Number(row.revision)<=revision))return null;
  if(!(Number(row.last_seen_revision)>=1&&Number(row.last_seen_revision)<=importRevision))return null;
  if(row.category_key!==null&&!categories.has(row.category_key))return null;
  if(row.owner_category_key!==null&&!categories.has(row.owner_category_key))return null;
  if(row.origin!=='m3u'&&row.origin!=='xmltv')return null;
  if(row.override_policy!==null&&!isPolicy(row.override_policy))return null;
  channels.set(row.channel_id,{channelId:row.channel_id,sourceId:row.source_id,origin:row.origin,name:row.name,categoryKey:row.category_key,ownerCategoryKey:row.owner_category_key,ownerCategoryNote:row.owner_category_note,ownerCategoryAt:row.owner_category_at,overridePolicy:row.override_policy,overrideNote:row.override_note,overrideAt:row.override_at,listed:Number(row.last_seen_revision)===importRevision});
 }
 return {revision,importRevision,sourceSha256:marker.source_sha256??null,planSha256:marker.plan_sha256??null,categories,channels};
}

// -> {ok:true,revision,empty,sourceSha256,categories,channels,lookup} | {ok:false,reason:'unavailable'|'absent'|'incomplete',lookup}
export async function readSnapshot(source){
 const db=database(source);
 if(!db)return failure('unavailable');
 let names;
 try{names=(await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('epg_channel_revision','epg_channel_cas','epg_channel_category','epg_channel')")).map(row=>row.name);}
 catch{return failure('unavailable');}
 if(!names.length)return failure('absent');
 if(TABLES.some(name=>!names.includes(name)))return failure('incomplete');
 for(let attempt=0;attempt<2;attempt++){
  let before,categoryRows,channelRows,after;
  try{before=await one(db,MARKER_SQL);categoryRows=await many(db,CATEGORY_SQL);channelRows=await many(db,CHANNEL_SQL);after=await one(db,MARKER_SQL);}catch{return failure('unavailable');}
  if(!before||!after)return failure('incomplete');
  if(Number(before.revision)!==Number(after.revision))continue;
  const built=build(before,categoryRows,channelRows);
  if(!built)return failure('incomplete');
  return {ok:true,empty:built.revision===0,...built,lookup:lookupOf(built.categories,built.channels,false)};
 }
 return failure('unavailable');
}

// ---- writes ---------------------------------------------------------------------------------------------------------------------------------------
async function fenced(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){return /CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY constraint failed/i.test(String(error?.message||error))?'conflict':'unavailable';}
}
async function readMarker(db){
 try{const row=await one(db,MARKER_SQL);return row?{revision:Number(row.revision),sourceSha256:row.source_sha256??null,planSha256:row.plan_sha256??null,categoryCount:Number(row.category_count),channelCount:Number(row.channel_count)}:null;}
 catch{return null;}
}

// Digest of the WHOLE normalized plan: categories with their policies and positions, and every channel. It is computed here, never taken from the caller,
// so the no-op below can never keep a stale category policy. `sourceSha256` is provenance of the provider files and decides nothing.
export async function planDigest(plan){
 const channels=[...plan.channels].sort((left,right)=>left.channelId<right.channelId?-1:left.channelId>right.channelId?1:0);
 const text=JSON.stringify([plan.categories.map(c=>[c.categoryKey,c.name,c.policy,c.position]),channels.map(c=>[c.channelId,c.sourceId??null,c.origin,c.name,c.categoryKey])]);
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
 return [...bytes].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Replaces classification and category policy from one import. Nothing is deleted for being missing: a channel the import no longer lists is kept, loses its
// category (so it is `known_only` unless it has an override) and reads `listed:false`; every override survives. `plan` is the ok result of planImport.
// An import whose whole plan digest equals the stored one at the current revision writes nothing.
// -> {ok:true,revision,unchanged?} | {ok:false,reason:'invalid'|'conflict'|'unavailable'}
export async function commitImport(source,{expectedRevision,sourceSha256,plan,now}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!plan?.ok||!isSha(sourceSha256)||!Number.isInteger(expectedRevision)||expectedRevision<0||typeof now!=='string')return {ok:false,reason:'invalid'};
 if(plan.channels.length>MAX_CHANNELS||plan.categories.length>MAX_CATEGORIES)return {ok:false,reason:'invalid'};
 const digest=await planDigest(plan);
 const marker=await readMarker(db);
 if(!marker)return {ok:false,reason:'unavailable'};
 if(marker.revision!==expectedRevision)return {ok:false,reason:'conflict'};
 if(marker.revision>0&&marker.planSha256===digest)return {ok:true,revision:marker.revision,unchanged:true};
 const revision=expectedRevision+1;
 const statements=[
  ['UPDATE epg_channel_revision SET revision=?, import_revision=?, source_sha256=?, plan_sha256=?, updated_at=? WHERE id=1 AND revision=?',[revision,revision,sourceSha256,digest,now,expectedRevision]],
  [FENCE_SQL,[]],
 ];
 for(const category of plan.categories){
  statements.push(['INSERT INTO epg_channel_category (category_key,name,policy,position,revision) VALUES (?,?,?,?,?) ON CONFLICT(category_key) DO UPDATE SET name=excluded.name, policy=excluded.policy, position=excluded.position, revision=excluded.revision',[category.categoryKey,category.name,category.policy,category.position,revision]]);
 }
 for(let start=0;start<plan.channels.length;start+=CHANNEL_CHUNK){
  const chunk=plan.channels.slice(start,start+CHANNEL_CHUNK);
  statements.push([
   'INSERT INTO epg_channel (channel_id,source_id,origin,name,category_key,revision,last_seen_revision) VALUES '+chunk.map(()=>'(?,?,?,?,?,?,?)').join(',')+' ON CONFLICT(channel_id) DO UPDATE SET source_id=COALESCE(excluded.source_id, epg_channel.source_id), name=COALESCE(excluded.name, epg_channel.name), category_key=excluded.category_key, revision=excluded.revision, last_seen_revision=excluded.last_seen_revision',
   chunk.flatMap(channel=>[channel.channelId,channel.sourceId??null,channel.origin,channel.name,channel.categoryKey,revision,revision]),
  ]);
 }
 statements.push(
  ['UPDATE epg_channel SET category_key=NULL, revision=? WHERE last_seen_revision<? AND category_key IS NOT NULL',[revision,revision]],
  // A category the owner assigned a channel to is kept even when the import no longer declares it (the owner decision never dangles).
  ['DELETE FROM epg_channel_category WHERE revision<? AND category_key NOT IN (SELECT owner_category_key FROM epg_channel WHERE owner_category_key IS NOT NULL)',[revision]],
  // The counts a reader proves completeness against are those of the stored rows (retained channels included), not of the import.
  ['UPDATE epg_channel_revision SET category_count=(SELECT COUNT(*) FROM epg_channel_category), channel_count=(SELECT COUNT(*) FROM epg_channel) WHERE id=1',[]],
 );
 const outcome=await fenced(db,statements);
 if(outcome==='conflict')return {ok:false,reason:'conflict'};
 if(outcome!=='ok'){
  // A lost reply is not a failed write. Success is claimed only when the marker holds exactly this plan (its whole digest) at the next revision.
  const after=await readMarker(db);
  if(after&&after.revision===revision&&after.planSha256===digest)return {ok:true,revision};
  return {ok:false,reason:'unavailable'};
 }
 return {ok:true,revision};
}

// The owner decisions of one or many known channels: the policy override (`override`) or the owner category (`category`), value null clears. All changes land in one
// batch under one compare-and-swap and ONE new revision, or none does. `keepNote` leaves each channel's stored note
// (`note` is then ignored); a cleared value drops its note either way. The batch is set-based (the changes travel as one JSON object, `{channelId: value}`), so its
// statement and bound-parameter counts do not grow with the list; the fence also demands that every listed row was updated. MAX_DECISIONS bounds the callers'
// request and answer size, not D1. -> {ok:true,revision} | {ok:false,reason:'invalid'|'unknown_channel'|'unknown_category'|'conflict'|'unavailable',channelIds?}
export const MAX_DECISIONS=200;
const DECISIONS={override:['override_policy','override_note','override_at'],category:['owner_category_key','owner_category_note','owner_category_at']};
export async function setDecisions(source,{expectedRevision,kind,changes,note=null,keepNote=false,now}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const valid=value=>value===null||(kind==='override'?isPolicy(value):typeof value==='string'&&value!=='');
 if(!Object.hasOwn(DECISIONS,kind)||!Array.isArray(changes)||!changes.length||changes.length>MAX_DECISIONS||!changes.every(change=>isChannelId(change?.channelId)&&valid(change.value))||new Set(changes.map(change=>change.channelId)).size!==changes.length||!Number.isInteger(expectedRevision)||expectedRevision<1||typeof now!=='string'||(note!==null&&typeof note!=='string'))return {ok:false,reason:'invalid'};
 const marker=await readMarker(db);
 if(!marker)return {ok:false,reason:'unavailable'};
 if(marker.revision!==expectedRevision)return {ok:false,reason:'conflict'};
 const [valueColumn,noteColumn,atColumn]=DECISIONS[kind];
 const ids=JSON.stringify(changes.map(change=>change.channelId));
 const stored=()=>many(db,`SELECT channel_id, ${valueColumn} AS value, ${noteColumn} AS note, ${atColumn} AS at, revision FROM epg_channel WHERE channel_id IN (SELECT value FROM json_each(?))`,[ids]);
 let rows,categories=[];
 try{
  rows=await stored();
  if(kind==='category')categories=(await many(db,'SELECT category_key FROM epg_channel_category')).map(row=>row.category_key);
 }catch{return {ok:false,reason:'unavailable'};}
 const known=new Set(rows.map(row=>row.channel_id));
 const unknown=changes.filter(change=>!known.has(change.channelId));
 if(unknown.length)return {ok:false,reason:'unknown_channel',channelIds:unknown.map(change=>change.channelId)};
 if(kind==='category'){
  const uncategorized=changes.filter(change=>change.value!==null&&!categories.includes(change.value));
  if(uncategorized.length)return {ok:false,reason:'unknown_category',channelIds:uncategorized.map(change=>change.channelId)};
 }
 const revision=expectedRevision+1;
 const outcome=await fenced(db,[
  ['UPDATE epg_channel_revision SET revision=?, updated_at=? WHERE id=1 AND revision=?',[revision,now,expectedRevision]],
  [FENCE_SQL,[]],
  [`UPDATE epg_channel SET ${valueColumn}=change.value, ${noteColumn}=CASE WHEN change.value IS NULL THEN NULL WHEN ? THEN ${noteColumn} ELSE ? END, ${atColumn}=CASE WHEN change.value IS NULL THEN NULL ELSE ? END, revision=? FROM json_each(?) AS change WHERE epg_channel.channel_id=change.key`,[keepNote?1:0,note,now,revision,JSON.stringify(Object.fromEntries(changes.map(change=>[change.channelId,change.value])))]],
  ['UPDATE epg_channel_cas SET ok=(changes()=?) WHERE id=1',[changes.length]],
 ]);
 if(outcome==='conflict')return {ok:false,reason:'conflict'};
 if(outcome!=='ok'){
  // Success only when every stored decision is exactly this request, note and time included; another writer's same-value decision is not ours.
  const after=await readMarker(db);
  if(after&&after.revision===revision){
   const before=new Map(rows.map(row=>[row.channel_id,row.note??null]));
   let landed;try{landed=new Map((await stored()).map(row=>[row.channel_id,row]));}catch{return {ok:false,reason:'unavailable'};}
   const ours=changes.every(({channelId,value})=>{
    const row=landed.get(channelId);
    return row&&Number(row.revision)===revision&&(row.value??null)===value&&(row.note??null)===(value===null?null:keepNote?before.get(channelId):note)&&(row.at??null)===(value===null?null:now);
   });
   return ours?{ok:true,revision}:{ok:false,reason:'conflict'};
  }
  return {ok:false,reason:'unavailable'};
 }
 return {ok:true,revision};
}

// Sets (or clears, policy null) the owner override of MANY known channels as one revision: one fenced batch of a bounded, fixed number of statements, however
// many channels (the ids travel as one JSON parameter). A channel whose override already is `policy` is not rewritten; nothing is written when none differs.
// An existing override note is kept (and dropped with a cleared override). One unknown id refuses the whole request.
// -> {ok:true,revision,changed} | {ok:false,reason:'invalid'|'unknown_channel'|'conflict'|'unavailable'}
export async function setOverrides(source,{expectedRevision,channelIds,policy,now}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(channelIds)||!channelIds.length||channelIds.length>MAX_CHANNELS||!channelIds.every(isChannelId)||new Set(channelIds).size!==channelIds.length||(policy!==null&&!isPolicy(policy))||!Number.isInteger(expectedRevision)||expectedRevision<1||typeof now!=='string')return {ok:false,reason:'invalid'};
 const marker=await readMarker(db);
 if(!marker)return {ok:false,reason:'unavailable'};
 if(marker.revision!==expectedRevision)return {ok:false,reason:'conflict'};
 const ids=JSON.stringify(channelIds);
 let counts;
 try{counts=await one(db,'SELECT COUNT(*) AS known, COALESCE(SUM(override_policy IS NOT ?),0) AS changed FROM epg_channel WHERE channel_id IN (SELECT value FROM json_each(?))',[policy,ids]);}catch{return {ok:false,reason:'unavailable'};}
 if(Number(counts?.known)!==channelIds.length)return {ok:false,reason:'unknown_channel'};
 const changed=Number(counts.changed);
 if(!changed)return {ok:true,revision:marker.revision,changed:0};
 const revision=expectedRevision+1,at=policy===null?null:now;
 const outcome=await fenced(db,[
  ['UPDATE epg_channel_revision SET revision=?, updated_at=? WHERE id=1 AND revision=?',[revision,now,expectedRevision]],
  [FENCE_SQL,[]],
  ['UPDATE epg_channel SET override_policy=?, override_note=CASE WHEN ? IS NULL THEN NULL ELSE override_note END, override_at=?, revision=? WHERE channel_id IN (SELECT value FROM json_each(?)) AND override_policy IS NOT ?',[policy,policy,at,revision,ids,policy]],
  ['UPDATE epg_channel_cas SET ok=(changes()=?) WHERE id=1',[changed]],
 ]);
 if(outcome==='conflict')return {ok:false,reason:'conflict'};
 if(outcome!=='ok'){
  // A lost reply: success only when exactly these rows carry this request at the next revision.
  const after=await readMarker(db);
  if(after&&after.revision===revision){
   let stored;try{stored=await one(db,'SELECT COUNT(*) AS n FROM epg_channel WHERE revision=? AND override_policy IS ? AND override_at IS ? AND channel_id IN (SELECT value FROM json_each(?))',[revision,policy,at,ids]);}catch{return {ok:false,reason:'unavailable'};}
   return Number(stored?.n)===changed?{ok:true,revision,changed}:{ok:false,reason:'conflict'};
  }
  return {ok:false,reason:'unavailable'};
 }
 return {ok:true,revision,changed};
}

// The single-channel forms (the Admin route). -> {ok:true,revision} | {ok:false,reason:'invalid'|'unknown_channel'|'unknown_category'|'conflict'|'unavailable'}
const single=async(source,kind,{channelId,value,expectedRevision,note,now})=>{
 const {channelIds,...result}=await setDecisions(source,{expectedRevision,kind,changes:[{channelId,value}],note,now});
 return result;
};
// Sets (policy one of POLICIES) or clears (policy null) the owner override of one known channel.
export async function setOverride(source,{policy,...args}){return single(source,'override',{...args,value:policy});}
// Assigns (categoryKey of an existing category) or clears (null) the OWNER category of one known channel. It is a separate field from the provider category:
// an import never writes or resets it.
export async function setOwnerCategory(source,{categoryKey,...args}){return single(source,'category',{...args,value:categoryKey});}

// ---- scan consumer (AIR-564, ADR 0187 decision 5) ---------------------------------------------------------------------------------------------
// One consistent snapshot (one revision) is materialized ONCE into an in-memory Map<channelId,{policy,basis}> for every channel it holds; the scan then does a single
// Map lookup per EPG show: no D1 read and no policy derivation per show, and a running scan never mixes revisions. The digest covers the revision and every
// (channelId, policy, basis), sorted, so the applied policy is reproducible from the event. An id the map does not hold is `known_only` with basis `unknown`.
// -> {ok:true,revision,digest,map,size} | {ok:false,reason:'unavailable'|'absent'|'incomplete'|'empty'}. An empty snapshot (revision 0) is refused too: it would
// silently turn every channel into known_only, and activation needs the imported snapshot.
export async function materializePolicies(source){
 const snapshot=await readSnapshot(source);
 if(!snapshot.ok)return {ok:false,reason:snapshot.reason};
 if(snapshot.empty||!snapshot.channels.size)return {ok:false,reason:'empty'};
 const map=new Map();
 for(const channelId of [...snapshot.channels.keys()].sort()){const {policy,basis}=snapshot.lookup.policyFor(channelId);map.set(channelId,Object.freeze({policy,basis}));}
 const text=JSON.stringify([snapshot.revision,[...map].map(([channelId,{policy,basis}])=>[channelId,policy,basis])]);
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
 return {ok:true,revision:snapshot.revision,digest:[...bytes].map(byte=>byte.toString(16).padStart(2,'0')).join(''),map,size:map.size};
}

// Registers the XMLTV channel ids the snapshot does not hold: origin `xmltv`, no provider id, no category, so the effective policy stays `known_only` and the
// channel shows in the admin unclassified queue. Idempotent and bounded: an id already present (from M3U or an earlier registration) is never re-created or
// modified (ON CONFLICT DO NOTHING), identity is the XMLTV id and never the name, and nothing is written when every id exists. It adds one revision (compare-and-swap
// on a fresh marker read, retried on a lost race) and changes no policy, override or classification, so a scan that pinned an earlier revision is unaffected.
// `channels` is [{channelId,name}] from the trusted XMLTV feed. A malformed id is skipped and counted. A lost reply is success only when every new id is stored as `xmltv`.
// -> {ok:true,registered,present,invalid,revision} | {ok:false,reason:'invalid'|'empty'|'conflict'|'capacity'|'unavailable'}
export async function registerXmltvChannels(source,{channels,now}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(channels)||typeof now!=='string')return {ok:false,reason:'invalid'};
 const wanted=new Map();let invalid=0;
 for(const item of channels){
  if(!item||!isChannelId(item.channelId)){invalid++;continue;}
  if(!wanted.has(item.channelId))wanted.set(item.channelId,typeof item.name==='string'&&item.name.trim()?item.name.trim().slice(0,200):null);
 }
 for(let attempt=0;attempt<3;attempt++){
  const marker=await readMarker(db);
  if(!marker)return {ok:false,reason:'unavailable'};
  if(marker.revision<1)return {ok:false,reason:'empty'};
  const ids=[...wanted.keys()],known=new Set();
  try{for(let start=0;start<ids.length;start+=50){const chunk=ids.slice(start,start+50);for(const row of await many(db,'SELECT channel_id FROM epg_channel WHERE channel_id IN ('+chunk.map(()=>'?').join(',')+')',chunk))known.add(row.channel_id);}}
  catch{return {ok:false,reason:'unavailable'};}
  const fresh=ids.filter(id=>!known.has(id));
  if(!fresh.length)return {ok:true,registered:0,present:ids.length,invalid,revision:marker.revision};
  if(marker.channelCount+fresh.length>MAX_CHANNELS)return {ok:false,reason:'capacity'};
  const revision=marker.revision+1;
  const statements=[
   ['UPDATE epg_channel_revision SET revision=?, updated_at=? WHERE id=1 AND revision=?',[revision,now,marker.revision]],
   [FENCE_SQL,[]],
  ];
  for(let start=0;start<fresh.length;start+=CHANNEL_CHUNK){
   const chunk=fresh.slice(start,start+CHANNEL_CHUNK);
   statements.push([
    'INSERT INTO epg_channel (channel_id,source_id,origin,name,category_key,revision,last_seen_revision) VALUES '+chunk.map(()=>"(?,NULL,'xmltv',?,NULL,?,(SELECT import_revision FROM epg_channel_revision WHERE id=1))").join(',')+' ON CONFLICT(channel_id) DO NOTHING',
    chunk.flatMap(id=>[id,wanted.get(id),revision]),
   ]);
  }
  statements.push(['UPDATE epg_channel_revision SET channel_count=(SELECT COUNT(*) FROM epg_channel) WHERE id=1',[]]);
  const outcome=await fenced(db,statements);
  if(outcome==='ok')return {ok:true,registered:fresh.length,present:ids.length-fresh.length,invalid,revision};
  if(outcome==='conflict')return {ok:false,reason:'conflict'};
  // The reply may be lost after the batch committed: ours only when the marker moved to the next revision and every new id is stored as an xmltv registration at it.
  const after=await readMarker(db);
  if(after&&after.revision===revision){
   // Every new id (the set is bounded by MAX_CHANNELS) must be stored as an xmltv registration at exactly this revision, and the marker count must equal the previous count plus the new ids.
   try{
    let stored=0;
    for(let start=0;start<fresh.length;start+=50){const chunk=fresh.slice(start,start+50);stored+=(await many(db,'SELECT channel_id FROM epg_channel WHERE origin=\'xmltv\' AND revision=? AND channel_id IN ('+chunk.map(()=>'?').join(',')+')',[revision,...chunk])).length;}
    if(stored===fresh.length&&after.channelCount===marker.channelCount+fresh.length)return {ok:true,registered:fresh.length,present:ids.length-fresh.length,invalid,revision};
   }catch{return {ok:false,reason:'unavailable'};}
   return {ok:false,reason:'conflict'};
  }
  if(after&&after.revision!==marker.revision)continue;
  return {ok:false,reason:'unavailable'};
 }
 return {ok:false,reason:'conflict'};
}
