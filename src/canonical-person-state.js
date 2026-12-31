// AIR-374 P2b (Accepted owner decisions 1 and 5 of ADR 0117; parent ADR 0099). The fenced PERSON-side canonical state writers: the person_dimension rows (identity and
// the effective localization) with what the projector's noteHeldLocalization does for a Person (the held-value alias and conflict), and the localization_conflict rows of
// one Film or Person outside a merge. Each write is ONE D1 batch through `fenced.commit` of src/canonical-mutations.js: it proves the marker is `d1`/`open` at the
// generation the caller read and the entity revision, and a lost proof rolls the batch back whole. While the marker is r2 or prepared (and legacy, held or unreadable)
// no statement reaches the database (`assertWritable`): the projector stays the only canonical writer. DORMANT: nothing in the Worker imports this module, it is not
// bundled and no route, job or cron calls it; the producer routing module only registers it, and it still dispatches nothing before `open`.
//
// What it writes and never writes
// - recordPersonState: person_dimension (identity, localization), the held-value alias in person_alias (add only), localization_conflict, and one canonical_revision bump.
//   It never touches the person row, person_external_id, film_person_credit, any other alias or any Film (mutatePerson owns the first three).
// - recordLocalizationConflicts: localization_conflict rows of one entity and one revision bump. Rows are keyed by their content, so a repeat is a no-op; nothing here
//   deletes a conflict (the projector clears a Film's conflicts only when it retires the Film, which is mergeFilms' fenced statement).
// - An owner or reviewed localization is never downgraded: guardReviewed (pure, moved here from the projector, same rule) keeps the stored value and records the
//   incoming one as a conflict and an alias, and the SQL upsert carries the same guard again inside the batch, so a state this snapshot did not see cannot be overwritten.
//
// Equivalence: for the same stored state and the same input, the statements below produce the same person_dimension, person_alias and localization_conflict rows as
// the retired projector's writePerson/noteHeldLocalization did; tests/canonical-person-state.mjs pins those outcomes on shared fixtures through the pure planners
// exported here.
//
// Idempotency (owner decision 5): `requestId` is a required, stable key the caller derives from the source event; it is validated and returned. There is NO table for
// a person-state receipt in schema 16 and this change adds no migration: a replay is recognised by CONTENT instead (the stored rows already equal what the write would
// leave, so the call returns `already:true` with no batch and no revision bump) and the revision CAS refuses a stale concurrent writer. A durable receipt per request id
// (the way film_localization_source carries request_id) needs its own table in a later schema and an owner GO; until then an unknown outcome is settled by replaying the
// same call (a no-op when it had applied) and by readback of the rows.
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {mirroredAliasRows,readMirroredAliasRows,plannedHolderOf,readShadowPlan,stateShadowStatements} from './canonical-person-shadow.js';
import {personSearchIndexPresent,personSearchIndexUnplanned,planPersonSearchMaintenance} from './person-search-index-writer.js';

const COLUMNS='dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at';
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const json=value=>value==null?null:JSON.stringify(value);
const parseJson=value=>value?JSON.parse(value):null;
const present=value=>value!==undefined&&value!==null&&value!=='';
const SLOTS=['identity','localization'];

// ---- pure rules (the projector's, moved into the mutation API) ----

// The stored dimension row as the domain state it represents.
export function dimensionView(row){
 const provenance=parseJson(row.provenance_json);
 const state={dimension:row.dimension,status:row.status,updatedAt:row.updated_at,source:row.source,sourceVersion:row.source_version,provenance:provenance?.authority||!row.authority?provenance:{...(provenance||{}),authority:row.authority},lastError:row.last_error,failureReason:row.failure_reason,retryAt:row.retry_at,attempts:row.attempts,nextAction:row.next_action};
 if(row.dimension==='localization')state.value=row.value;
 return state;
}

export function reviewedWrite(state){
 if(state?.status!=='reviewed')return false;
 const authority=state.provenance?.authority||state.sourceVersion||state.source;
 return authority==='owner';
}

// May this incoming state replace the stored reviewed one? Only an owner review replaces a reviewed Person name. Dictionary is not a Person write authority (AIR-766 / ADR 0236 S9); stored dictionary rows are no display name (AIR-980) and stay stored as evidence only (the O5 demotion operator is deleted).
export function replacesStored(stored,incoming){
 if(stored?.authority==='owner')return incoming?.status==='reviewed'&&incoming?.provenance?.authority==='owner';
 return reviewedWrite(incoming);
}

// A reviewed or owner value is never downgraded: the stored state is kept, and an incoming value that differs becomes a conflict and an alias.
// entity: {localization, localizationConflicts?, aliases?}; stored: the stored person_dimension row of the localization (or null).
export function guardReviewed(entity,stored,kind){
 if(!stored||stored.status!=='reviewed'||replacesStored(stored,entity.localization))return entity;
 const incoming=entity.localization||{};
 const conflicts=[...(entity.localizationConflicts||[])];
 const aliases=[...(entity.aliases||[])];
 const reason=stored.authority==='owner'?'owner_kept':'reviewed_kept';
 if(incoming.value&&incoming.value!==stored.value){
  conflicts.push({value:incoming.value,source:incoming.source||null,provenance:incoming.provenance??null,at:incoming.updatedAt||stored.updated_at,reason});
  aliases.push({kind,value:incoming.value,provenance:incoming.provenance??null});
 }
 return {...entity,localization:dimensionView(stored),localizationConflicts:conflicts,aliases};
}

export function dimensionParams(id,state,slot){
 if(!SLOTS.includes(slot)||!plain(state)||!state.status||!state.updatedAt)throw failed('film_person_invalid');
 if(state.dimension!==undefined&&state.dimension!==slot)throw failed('film_person_invalid');
 return [id,slot,state.status,state.source??null,state.sourceVersion??null,json(state.provenance),state.value??null,state.provenance?.authority??null,state.lastError??null,state.failureReason??null,state.retryAt??null,state.attempts??0,state.nextAction??'none',state.updatedAt];
}

// The conflict row, with the projector's content-derived id.
export function conflictParams(kind,id,conflict){
 if(!plain(conflict)||!present(conflict.reason)||!present(conflict.at))throw failed('film_person_invalid');
 return [kind+':'+id+':'+JSON.stringify({reason:conflict.reason,value:conflict.value??null,source:conflict.source??null}),kind,id,conflict.value??null,conflict.source??null,json(conflict.provenance),conflict.provenance?.authority??null,conflict.reason,conflict.at];
}

const CONFLICT_INSERT='INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,provenance_json,authority,reason,at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING';
const ALIAS_INSERT='INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(person_id,kind,value) DO NOTHING';
// The name `prefer` replaces must stay visible: a stored row of the same value takes the mark, unless it is the owner's already (that one is listed). Its other fields, the command mark among them, stay.
const ALIAS_PREVIOUS="INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(person_id,kind,value) DO UPDATE SET provenance_json=json_patch(COALESCE(person_alias.provenance_json,'{}'),excluded.provenance_json) WHERE CASE WHEN json_valid(COALESCE(person_alias.provenance_json,'{}')) THEN COALESCE(json_extract(person_alias.provenance_json,'$.authority'),'')<>'owner' ELSE 0 END";
const LOCALIZATION_UPSERT=`INSERT INTO person_dimension (person_id,${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(person_id,dimension) DO UPDATE SET status=excluded.status,source=excluded.source,source_version=excluded.source_version,provenance_json=excluded.provenance_json,value=excluded.value,authority=excluded.authority,last_error=excluded.last_error,failure_reason=excluded.failure_reason,retry_at=excluded.retry_at,attempts=excluded.attempts,next_action=excluded.next_action,updated_at=excluded.updated_at WHERE person_dimension.status<>'reviewed' OR (excluded.status='reviewed' AND excluded.authority='owner')`;
const HOLD="status='reviewed' AND NOT (value IS ?) AND NOT (authority='owner' AND ?='reviewed' AND ?='owner')";

// What the in-batch SQL guard does, evaluated on a stored row: does the upsert overwrite it? params are dimensionParams(...)
export function upsertOverwrites(stored,params){
 if(!stored)return true;
 const status=params[2],authority=params[7];
 if(stored.status!=='reviewed')return true;
 return status==='reviewed'&&authority==='owner';
}
// What the in-batch held-value statements (the projector's noteHeldLocalization) do for a stored row and the incoming state: the conflict reason, or null.
// SQL three-valued logic is kept on purpose: a NULL incoming authority or source makes the "replaces" test NULL, and a NULL hold does not fire (nothing is recorded).
const and3=(...v)=>v.includes(false)?false:v.includes(null)?null:true;
const or3=(...v)=>v.includes(true)?true:v.includes(null)?null:false;
const not3=v=>v===null?null:!v;
const eq3=(left,right)=>left==null||right==null?null:left===right;
const in3=(value,list)=>value==null?null:list.includes(value);
export function heldReason(stored,incoming){
 if(!stored||stored.status!=='reviewed')return null;
 const status=incoming?.status??null,authority=incoming?.provenance?.authority??null;
 // HOLD suppresses only an owner review over a STORED owner value: over a dictionary or bridge row the incoming owner value is held as well (and then overwrites).
 const replaced=and3(eq3(stored.authority??null,'owner'),eq3(status,'reviewed'),eq3(authority,'owner'));
 return and3((stored.value??null)!==(incoming?.value??null),not3(replaced))===true?(stored.authority==='owner'?'owner_kept':'reviewed_kept'):null;
}

// The two statements of the projector's noteHeldLocalization for a Person (alias of the held incoming value, then the conflict row).
function heldStatements(id,incoming){
 const value=incoming?.value??null,source=incoming?.source??null,status=incoming?.status??null,authority=incoming?.provenance?.authority??null,at=incoming?.updatedAt??null,provenance=json(incoming?.provenance);
 return [
  [`INSERT INTO person_alias (person_id,kind,value,provenance_json) SELECT person_id,?,?,? FROM person_dimension WHERE person_id=? AND dimension='localization' AND ${HOLD} AND ? IS NOT NULL ON CONFLICT(person_id,kind,value) DO NOTHING`,['name',value,provenance,id,value,status,authority,value]],
  [`INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,provenance_json,authority,reason,at) SELECT ?||':'||?||':'||json_object('reason',CASE WHEN authority='owner' THEN 'owner_kept' ELSE 'reviewed_kept' END,'value',?,'source',?),?,?,?,?,?,authority,CASE WHEN authority='owner' THEN 'owner_kept' ELSE 'reviewed_kept' END,? FROM person_dimension WHERE person_id=? AND dimension='localization' AND ${HOLD} ON CONFLICT(id) DO NOTHING`,['person',id,value,source,'person',id,value,source,provenance,at,id,value,status,authority]],
 ];
}

// Pure planner: the statements (without the fence head and the revision bump) the projector's writePerson would run for the Person STATE, given the stored
// localization row. input: {id, person:{identity?, localization?, localizationConflicts?}}; stored: the person_dimension localization row or null.
// Returns {statements, identity, localization, conflicts, aliases} where the last four are the final rows the write leaves (for the replay check and the harness).
export function planPersonState(input,stored=null,{retracting=false}={}){
 const id=fenced.personId(input?.id);
 const person=input?.person;
 if(!plain(person)||(!retracting&&!person.identity&&!person.localization&&!(Array.isArray(person.aliases)&&person.aliases.length)))throw failed('film_person_invalid');
 if(person.aliases!==undefined&&(!Array.isArray(person.aliases)||person.aliases.some(item=>!plain(item)||item.kind!=='name'||typeof item.value!=='string'||!item.value||item.value.length>300)))throw failed('film_person_invalid');
 if(person.localizationConflicts!==undefined&&!Array.isArray(person.localizationConflicts))throw failed('film_person_invalid');
 const statements=[[fenced.assertSql('EXISTS (SELECT 1 FROM person WHERE id=?)'),[id]]];
 const out={statements,identity:null,localization:null,conflicts:[],aliases:[],heldIncoming:null};
 let guarded={localization:person.localization,localizationConflicts:person.localizationConflicts||[],aliases:[]};
 const dictionaryWrite=person.localization&&(person.localization.provenance?.authority==='dictionary'||person.localization.source==='dictionary')&&person.localization.provenance?.authority!=='owner';
 if(person.localization){
  guarded=guardReviewed(guarded,stored,'name');
  const holdSource=dictionaryWrite?person.localization:guarded.localization;
  if(!dictionaryWrite)out.localization=dimensionParams(id,guarded.localization,'localization');
  out.heldIncoming=holdSource;
  for(const item of guarded.aliases){
   if(!present(item.value))throw failed('film_person_invalid');
   statements.push([ALIAS_INSERT,[id,item.kind||'name',item.value,json(item.provenance)]]);
   out.aliases.push({kind:item.kind||'name',value:item.value});
  }
  for(const item of heldStatements(id,holdSource))statements.push(item);
 }
 // AIR-982 S6a (ADR 0270 decision 6): the owner's name variant. A legacy `person_alias` row of kind `name` whose provenance names the owner; the SAME batch mirrors it into the record's shadow aliases
 // (stateShadowStatements), which is where the canonical reader and the search unit read it. `ON CONFLICT DO NOTHING` keeps a stored alias of the same value as it is.
 for(const item of person.aliases||[]){
  statements.push([item.provenance?.source==='previous'?ALIAS_PREVIOUS:ALIAS_INSERT,[id,'name',item.value,json(item.provenance)]]);
  out.aliases.push({kind:'name',value:item.value});
 }
 if(person.identity){
  out.identity=dimensionParams(id,person.identity,'identity');
  statements.push(["DELETE FROM person_dimension WHERE person_id=? AND dimension<>'localization'",[id]]);
  statements.push(['INSERT INTO person_dimension (person_id,'+COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',out.identity]);
 }
 if(out.localization)statements.push([LOCALIZATION_UPSERT,out.localization]);
 for(const item of guarded.localizationConflicts){
  const row=conflictParams('person',id,item);
  out.conflicts.push(row[0]);
  statements.push([CONFLICT_INSERT,row]);
 }
 return out;
}

// Pure planner of the standalone conflict rows of one entity. Duplicate ids inside one call are written once.
export function planConflicts(kind,id,conflicts){
 if(kind!=='film'&&kind!=='person')throw failed('film_person_invalid');
 if(kind==='film')fenced.filmId(id);else fenced.personId(id);
 if(!Array.isArray(conflicts)||!conflicts.length)throw failed('film_person_invalid');
 const rows=new Map();
 for(const item of conflicts){const row=conflictParams(kind,id,item);if(!rows.has(row[0]))rows.set(row[0],row);}
 return [...rows.values()];
}

// ---- replay check (content, no receipt table) ----
const same=(row,params)=>!!row&&COLUMNS.split(',').every((key,index)=>{const left=row[key]??null,right=params[index+1]??null;return left===right||(typeof left==='number'&&Number(right)===left);});
const exists=async(db,sql,params)=>!!(await one(db,sql,params));

async function personStateSatisfied(db,id,plan,stored){
 if(plan.identity){
  const row=await one(db,`SELECT ${COLUMNS} FROM person_dimension WHERE person_id=? AND dimension='identity'`,[id]);
  if(!same(row,plan.identity))return false;
 }
 const conflicts=new Set(plan.conflicts),aliases=[...plan.aliases];
 if(plan.localization){
  // Either the upsert would overwrite the stored row (then the stored row must already equal it) or the guard keeps the stored row (nothing to compare).
  if(upsertOverwrites(stored,plan.localization)&&!same(stored,plan.localization))return false;
  const reason=heldReason(stored,plan.heldIncoming);
  if(reason){
   const value=plan.heldIncoming?.value??null;
   conflicts.add('person:'+id+':'+JSON.stringify({reason,value,source:plan.heldIncoming?.source??null}));
   if(value!==null)aliases.push({kind:'name',value});
  }
 }
 for(const key of conflicts)if(!(await exists(db,'SELECT 1 AS x FROM localization_conflict WHERE id=?',[key])))return false;
 for(const item of aliases)if(!(await exists(db,'SELECT 1 AS x FROM person_alias WHERE person_id=? AND kind=? AND value=?',[id,item.kind,item.value])))return false;
 return true;
}

// AIR-982 S2 (ADR 0270 decision 3): the search unit of the Person that holds the record, rewritten in the SAME fenced batch as the state write. `null` while the staged index tables are absent (the writer is then exactly
// what it was). The name delta is read off this write's own parameters: the localization row the upsert leaves (its in-batch guard evaluated on the stored row), the legacy aliases it adds (the guarded value's alias and the
// held-value alias) and the set-based mirror of every legacy alias of the record into its shadow aliases; the record is admitted to its planned holder. The seam's input fence proves the model inside the batch.
// What ALIAS_PREVIOUS leaves in a map of a record's legacy rows.
function markPrevious(rows,kind,value,provenance){
 const key=kind+'\u0000'+value,have=rows.get(key);
 let old=null;try{old=JSON.parse(have?.provenance_json??'null');}catch{return;}
 if(!have||old?.authority!=='owner')rows.set(key,{kind,value,provenance_json:JSON.stringify({...old,...JSON.parse(provenance)})});
}

async function planStateSearchIndex(db,{id,stored,plan,planned,at,retract=[]}){
 if(!(await personSearchIndexPresent(db)))return null;
 if(!planned)throw personSearchIndexUnplanned();
 const own=retract.find(item=>item.id===id);
 const legacy=(await many(db,'SELECT kind,value,provenance_json FROM person_alias WHERE person_id=?',[id])).filter(row=>!retractedLegacy(own,row));
 const held=plan.heldIncoming?.value??null;
 const rows=new Map(legacy.map(row=>[row.kind+'\u0000'+row.value,row]));
 const add=(kind,value,provenance)=>{const key=kind+'\u0000'+value;if(!rows.has(key))rows.set(key,{kind,value,provenance_json:provenance});};
 if(own?.keep)markPrevious(rows,'name',own.keep,json(PREVIOUS_PROVENANCE));
 for(const [sql,params] of plan.statements){
  if(sql===ALIAS_INSERT)add(params[1],params[2],params[3]);
  else if(sql===ALIAS_PREVIOUS)markPrevious(rows,params[1],params[2],params[3]);
 }
 if(held!==null&&heldReason(stored,plan.heldIncoming))add('name',held,json(plan.heldIncoming.provenance));
 const mirrored=await readMirroredAliasRows(db,id,[...rows.values()]);
 // AIR-1320: a record that keeps an older owner value as a replaced name gets its legacy aliases mirrored as well.
 const keeping=[];
 for(const item of retract){
  if(item.id===id||!item.keep)continue;
  const kept=new Map((await many(db,'SELECT kind,value,provenance_json FROM person_alias WHERE person_id=?',[item.id])).filter(row=>!retractedLegacy(item,row)).map(row=>[row.kind+'\u0000'+row.value,row]));
  markPrevious(kept,'name',item.keep,json(PREVIOUS_PROVENANCE));
  keeping.push([item,await readMirroredAliasRows(db,item.id,[...kept.values()])]);
 }
 return planPersonSearchMaintenance(db,{assertSql:fenced.assertSql,personIds:[planned.holder],admits:[id],present:true,apply:world=>{
  world.admit(id,planned.holder);
  for(const item of retract){
   if(item.dimension)world.setLocalization(item.id,null);
   for(const [value,source] of item.aliases)world.removeAlias(item.id,value,source);
  }
  for(const [item,list] of keeping)for(const row of mirroredAliasRows(list,at))world.upsertAlias(item.id,row,{mode:'ignore'});
  if(plan.localization&&upsertOverwrites(stored,plan.localization)){
   const p=plan.localization;
   world.setLocalization(id,{status:p[2],source:p[3],authority:p[7],value:p[6],provenance_json:p[5],observed_at:p[13]});
  }
  for(const row of mirroredAliasRows(mirrored,at))world.upsertAlias(id,row,{mode:'ignore'});
 }});
}

// AIR-1320. What one record loses when the owner deletes or edits a name: {id, expectedRevision, dimension: its owner localization goes, aliases: [[value,source]] shadow rows, legacy: [[value,source]] legacy rows,
// keep: an older owner value that stays as a replaced name}. Source rows and every value of another authority are never part of it.
export const OWNER_RETRACT_MAX=8;
const PREVIOUS_PROVENANCE={authority:'owner',source:'previous'};
const provenanceSource=text=>{try{const value=JSON.parse(text??'null');return value?.authority==='owner'?value.source:null;}catch{return null;}};
const retractedLegacy=(item,row)=>!!item&&row.kind==='name'&&item.legacy.some(([value,source])=>value===row.value&&source===provenanceSource(row.provenance_json));
const LEGACY_DELETE="DELETE FROM person_alias WHERE person_id=? AND kind='name' AND value=? AND CASE WHEN json_valid(provenance_json) THEN json_extract(provenance_json,'$.authority')='owner' AND json_extract(provenance_json,'$.source')=? ELSE 0 END";
function retractStatements(item){
 const id=fenced.personId(item.id);
 const out=[];
 if(item.dimension)out.push(["DELETE FROM person_dimension WHERE person_id=? AND dimension='localization' AND authority='owner'",[id]]);
 for(const [value,source] of item.legacy)out.push([LEGACY_DELETE,[id,value,source]]);
 for(const [value,source] of item.aliases)out.push(["DELETE FROM person_record_alias WHERE record_id=? AND kind='name' AND value=? AND source=?",[id,value,source]]);
 if(item.keep)out.push([ALIAS_PREVIOUS,[id,'name',item.keep,json(PREVIOUS_PROVENANCE)]]);
 return out;
}

async function currentRevision(db,kind,id){return Number((await one(db,'SELECT revision FROM canonical_revision WHERE kind=? AND id=?',[kind,id]))?.revision??0);}

// Read-only (AIR-374 P3a Person units, ADR 0126). What a producer needs BEFORE it creates a receipt: does the Person exist, would recordPersonState open no batch (the stored rows already hold the planned state, the writer's own
// `already` test), and the entity revision to plan against. It runs the same pure planner and the same satisfied test as the writer over the same stored rows and writes nothing, so a pre-planned no-op is exactly a call the writer
// would answer with `already:true`. It throws what the planner throws (invalid input): a refusal that exists before a receipt does. A missing Person is `absent` (the writer would refuse it with film_person_reference).
export async function readPersonStatePlan(env,input){
 const id=fenced.personId(input?.id);
 if(!plain(input?.person))throw failed('film_person_invalid');
 const db=database(env);
 const revision=await currentRevision(db,'person',id);
 if(!(await one(db,'SELECT 1 AS x FROM person WHERE id=?',[id])))return {absent:true,noop:false,revision};
 const stored=await one(db,`SELECT ${COLUMNS} FROM person_dimension WHERE person_id=? AND dimension='localization'`,[id]);
 const plan=planPersonState({id,person:input.person},stored);
 return {absent:false,noop:await personStateSatisfied(db,id,plan,stored),revision};
}

// Fenced write of one Person's dimension state. One batch; a replay of an applied write (same content) returns without a batch.
// input: {id, expectedRevision, at, requestId, person:{identity?:{status,source,sourceVersion,provenance,lastError,failureReason,retryAt,attempts,nextAction,updatedAt},
//         localization?:{...same, value}, localizationConflicts?:[{value,source,provenance,at,reason}]}, retract?:[see retractStatements]}
// `retract` (AIR-1320, the owner's delete and edit only) removes owner name rows of member records in the SAME batch, before the writes of `person`, which may then be empty.
export async function recordPersonState(env,input){
 const id=fenced.personId(input?.id),expected=fenced.revisionOf(input?.expectedRevision),at=fenced.text(input?.at),requestId=fenced.text(input?.requestId);
 if(!plain(input?.person))throw failed('film_person_invalid');
 const tail=fenced.receiptTail(input.receiptMark,{kind:'person',id});
 const gate=fenced.bindProducerFence(env,assertWritable(await readAuthority(env)));
 const db=database(env);
 if(!(await one(db,'SELECT 1 AS x FROM person WHERE id=?',[id])))throw failed('film_person_reference');
 const retract=input.retract||[];
 if(retract.length>OWNER_RETRACT_MAX)throw failed('film_person_bounded');
 const current=await one(db,`SELECT ${COLUMNS} FROM person_dimension WHERE person_id=? AND dimension='localization'`,[id]);
 const stored=retract.some(item=>item.id===id&&item.dimension)?null:current;
 const plan=planPersonState({id,person:input.person},stored,{retracting:retract.length>0});
 if(!retract.length&&await personStateSatisfied(db,id,plan,stored))return {id,revision:await currentRevision(db,'person',id),already:true,requestId};
 const shadowPlan=await readShadowPlan(env);
 const others=retract.filter(item=>item.id!==id);
 const entities=[{kind:'person',id,expected},...others.map(item=>({kind:'person',id:fenced.personId(item.id),expected:fenced.revisionOf(item.expectedRevision)}))];
 const statements=fenced.head(gate,entities);
 let retracted=0;
 for(const item of retract)for(const statement of retractStatements(item)){statements.push(statement);retracted+=1;}
 for(const item of plan.statements)statements.push(item);
 // AIR-982 S6a: an owner name write pins the HOLDER Person the owner saw. The carrier record revision alone does not move when a merge, split or detach moves the record, so the holder revision and the record's membership are asserted inside the same batch.
 const holder=input.holder;
 if(holder!==undefined){
  if(!plain(holder)||typeof holder.personId!=='string'||!Number.isSafeInteger(holder.expectedRevision))throw failed('film_person_invalid');
  statements.push([fenced.assertSql("COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=?),0)=? AND EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)"),[holder.personId,holder.expectedRevision,id,holder.personId]]);
 }
 // AIR-755: the alias and held-value rows are legacy evidence; the same batch mirrors them and revises the current holder.
 const planned=shadowPlan.state==='ready'?await plannedHolderOf(env,shadowPlan,id,{externalIds:[],aliases:[]}):null;
 const shadow=await stateShadowStatements(env,{assertSql:fenced.assertSql,BUMP:fenced.BUMP},shadowPlan,{id,at,planned});
 statements.push(...shadow);
 statements.push([fenced.BUMP,['person',id,at]]);
 let extra=retracted;
 for(const item of others){
  if(item.keep){
   const mirror=await stateShadowStatements(env,{assertSql:fenced.assertSql,BUMP:fenced.BUMP},shadowPlan,{id:item.id,at,planned:shadowPlan.state==='ready'?await plannedHolderOf(env,shadowPlan,item.id,{externalIds:[],aliases:[]}):null});
   statements.push(...mirror);extra+=mirror.length;
  }
  statements.push([fenced.BUMP,['person',item.id,at]]);extra+=3;
 }
 const index=await planStateSearchIndex(db,{id,stored,plan,planned,at,retract});
 await fenced.commit(env,gate,statements,entities,tail,index?index.statements:[],fenced.MUTATION_STATEMENT_CAP+shadow.length+(holder!==undefined?1:0)+extra);
 return {id,revision:expected+1,already:false,requestId};
}

// Fenced write of localization_conflict rows of one Film or Person (outside a merge). Rows are idempotent by their content id; nothing is deleted.
// input: {kind:'film'|'person', id, expectedRevision, at, requestId, conflicts:[{value,source,provenance,at,reason}]}
export async function recordLocalizationConflicts(env,input){
 const kind=input?.kind;
 const rows=planConflicts(kind,input?.id,input?.conflicts);
 const id=input.id,expected=fenced.revisionOf(input.expectedRevision),at=fenced.text(input.at),requestId=fenced.text(input.requestId);
 const tail=fenced.receiptTail(input.receiptMark,{kind,id});
 const gate=fenced.bindProducerFence(env,assertWritable(await readAuthority(env)));
 const db=database(env);
 if(kind==='film'&&await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]))throw failed('film_person_redirect');
 if(!(await one(db,kind==='film'?'SELECT 1 AS x FROM film WHERE id=?':'SELECT 1 AS x FROM person WHERE id=?',[id])))throw failed('film_person_reference');
 const have=new Set((await many(db,`SELECT id FROM localization_conflict WHERE id IN (${rows.map(()=>'?').join(',')})`,rows.map(row=>row[0]))).map(row=>row.id));
 if(rows.every(row=>have.has(row[0])))return {id,revision:await currentRevision(db,kind,id),already:true,written:0,requestId};
 const entities=[{kind,id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push(kind==='film'?[fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id,id]]:[fenced.assertSql('EXISTS (SELECT 1 FROM person WHERE id=?)'),[id]]);
 for(const row of rows)statements.push([CONFLICT_INSERT,row]);
 statements.push([fenced.BUMP,[kind,id,at]]);
 await fenced.commit(env,gate,statements,entities,tail);
 return {id,revision:expected+1,already:false,written:rows.filter(row=>!have.has(row[0])).length,requestId};
}

// The calls and the readback entries the producer routing module registers (it assigns them next to its own tables).
export const PERSON_STATE_CALLS={recordPersonState,recordLocalizationConflicts};
export const PERSON_STATE_RECONCILE={
 recordPersonState:{kind:()=>'person',id:input=>input.id,byRequestId:false,byReplay:true},
 recordLocalizationConflicts:{kind:input=>input.kind,id:input=>input.id,byRequestId:false,byReplay:true},
};
