// AIR-907 (ADR 0246 G3 input). OFFLINE and INERT: the read-only CAPTURE of the I4 Diary tables that feeds `recoverDiaryCommitment`.
// Nothing here runs against production by itself. Every statement is a SELECT; the paged reads are keyset-ordered over the primary key.
//
// Two passes. The tables are read twice with the pins (counts, guard, stage, ratings mode and cutover) read before and after. The capture
// is accepted only when both passes and both pin reads agree exactly; the ratings GENERATION is recorded but never compared. Any difference
// is `capture_unstable`, a count that disagrees with its own rows is `capture_inconsistent`. `recoverFromCapture` takes the overlapping
// document-array order of refs from a later freeze (`refOrder`) so the hasher matches the accepted package; extra later keys are ignored
// and captured keys missing from the later freeze stay in the recovered baseline so G2 catch-up can DELETE them. I4 itself has no such column.
//
// Preconditions: the guard is the singleton 1/1, Stage A is open at its flip generation, Stage B has no recorded flip, the legacy ratings
// authority is d1/open, and the table counts equal the counts of the accepted AIR-906 package. Stage C is not a precondition (it may already
// be open). The accepted commitment is the recorded envelope below, a reviewed constant, never an input of the capture.
import {FREEZE_READS,isReadOnlyStatement,one,all,pages,rowSetDigest,READ_PAGE} from './personal-diary-freeze.js';
import {canonicalJson} from './personal-baseline.js';
import {PersonalDiaryImportError} from './personal-diary-import.js';
import {RECOVERY_TABLES,recoverDiaryCommitment} from './personal-diary-recovery.js';

const refuse=(code,detail)=>new PersonalDiaryImportError(code,detail);

// The accepted AIR-906 envelope (Controller acceptance of the live create-only import, 21.12.2026). Counts are the imported I4 rows
// (82 viewings + 16 lookups + 20 refs + 1 control + 1 cursor = 120). Pending and excluded keys are not stored and are not part of this pin.
export const ACCEPTED_AIR_906=Object.freeze({
 pins:Object.freeze({
  planDigest:'dd903c02ed2946a9d8b08e0baa4db4133f2462d0a770f29f9af5072199214078',
  manifestId:'air-906-b-g2-freeze-2026-12-21',
  manifestDigest:'954f05a8d618378c76111d746da80ed09c1407482b6bbd8fe14465b4304fde30',
  at:'2026-12-20T23:49:22.000Z',
  chunkStatements:40,
  packageDigest:'ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532',
  chunks:6,rows:120,
 }),
 counts:Object.freeze({personal_viewing:82,personal_removal_lookup:16,personal_removal_ref:20,personal_removal_control:1,personal_diary_cursor:1}),
});

const KEYS={
 personal_viewing:['film_id','viewing_key'],personal_removal_lookup:['lid'],personal_removal_ref:['lid','event_key'],
 personal_removal_control:['id'],personal_diary_cursor:['id'],
};
const after=cols=>cols.length===1?cols[0]+'>?':'('+cols[0]+'>? OR ('+cols[0]+'=? AND '+after(cols.slice(1))+'))';
const afterParams=(cols,a)=>cols.length===1?[a[cols[0]]]:[a[cols[0]],a[cols[0]],...afterParams(cols.slice(1),a)];
const firstCursor=cols=>Object.fromEntries(cols.map(c=>[c,c==='id'?-1:'']));

export const RECOVERY_READS=Object.freeze({
 ratings:FREEZE_READS.authority,
 guard:()=>['SELECT id,ok FROM personal_guard ORDER BY id',[]],
 stage:()=>['SELECT stage,state,generation,flip_generation FROM personal_stage ORDER BY stage',[]],
 count:table=>{if(!RECOVERY_TABLES[table])throw refuse('capture_invalid','table');return ['SELECT COUNT(*) AS n FROM '+table,[]];},
 page:(table,cursor=null,limit=READ_PAGE)=>{
  if(!RECOVERY_TABLES[table])throw refuse('capture_invalid','table');
  const cols=KEYS[table],a=cursor??firstCursor(cols);
  return ['SELECT '+RECOVERY_TABLES[table].join(',')+' FROM '+table+' WHERE '+after(cols)+' ORDER BY '+cols.join(',')+' LIMIT ?',[...afterParams(cols,a),limit]];
 },
});
for(const table of Object.keys(RECOVERY_TABLES))if(!isReadOnlyStatement(RECOVERY_READS.page(table)[0])||!isReadOnlyStatement(RECOVERY_READS.count(table)[0]))throw new Error('recovery reads must be SELECT-only');

async function readPins(db){
 const ratings=await one(db,RECOVERY_READS.ratings());
 const counts={};
 for(const table of Object.keys(RECOVERY_TABLES)){
  const row=await one(db,RECOVERY_READS.count(table));
  if(!row||!Number.isInteger(row.n)||row.n<0)throw refuse('capture_inconsistent','count of '+table);
  counts[table]=row.n;
 }
 return {ratings,guard:await all(db,RECOVERY_READS.guard()),stage:await all(db,RECOVERY_READS.stage()),counts};
}
export const stable=pins=>({ratings:pins.ratings&&{mode:pins.ratings.mode,cutover:pins.ratings.cutover},guard:pins.guard,stage:pins.stage,counts:pins.counts});
async function readTables(db,pageSize){
 const out={};
 for(const table of Object.keys(RECOVERY_TABLES)){
  const cols=KEYS[table];
  out[table]=await pages(db,(cursor,limit)=>RECOVERY_READS.page(table,cursor??null,limit),r=>Object.fromEntries(cols.map(c=>[c,r[c]])),pageSize);
 }
 return out;
}
const setsOf=async tables=>Object.fromEntries(await Promise.all(Object.entries(tables).map(async([t,rows])=>[t,await rowSetDigest(rows)])));

export async function collectDiaryRecoveryCapture(db,{pageSize=READ_PAGE}={}){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>READ_PAGE)throw refuse('capture_invalid','page size');
 const before=await readPins(db);
 const first=await readTables(db,pageSize);
 const second=await readTables(db,pageSize);
 const afterPins=await readPins(db);
 const rowSets=await setsOf(first),rowSets2=await setsOf(second);
 if(canonicalJson(stable(before))!==canonicalJson(stable(afterPins))||canonicalJson(rowSets)!==canonicalJson(rowSets2))throw refuse('capture_unstable');
 for(const [table,rows] of Object.entries(first))if(rows.length!==before.counts[table])throw refuse('capture_inconsistent',table+': rows '+rows.length+' count '+before.counts[table]);
 return {pins:{before,after:afterPins},tables:first,rowSets};
}

const isInt=v=>Number.isInteger(v)&&v>=0;
const isAuth=a=>!!a&&typeof a==='object'&&!Array.isArray(a)&&typeof a.mode==='string'&&typeof a.cutover==='string'&&isInt(a.generation);
export function validatePinImage(pins,side='before'){
 const bad=what=>refuse('recovery_precondition','pin image '+side+': '+what);
 if(!pins||typeof pins!=='object'||Array.isArray(pins))throw bad('missing');
 if(!isAuth(pins.ratings))throw bad('ratings');
 if(!Array.isArray(pins.guard)||pins.guard.some(r=>!r||typeof r!=='object'))throw bad('guard');
 if(!Array.isArray(pins.stage)||pins.stage.some(r=>!r||typeof r!=='object'||typeof r.stage!=='string'||typeof r.state!=='string'||!isInt(r.generation)||!(r.flip_generation===null||isInt(r.flip_generation))))throw bad('stage');
 if(!pins.counts||typeof pins.counts!=='object')throw bad('counts');
 for(const table of Object.keys(RECOVERY_TABLES))if(!isInt(pins.counts[table]))throw bad('count of '+table);
 return true;
}

export function checkRecoveryPreconditions(capture,{counts=ACCEPTED_AIR_906.counts}={}){
 const pins=capture?.pins?.before;
 if(!pins)throw refuse('recovery_precondition','pins');
 validatePinImage(pins,'before');
 const guard=pins.guard;
 if(!Array.isArray(guard)||guard.length!==1||Number(guard[0].id)!==1||Number(guard[0].ok)!==1)throw refuse('recovery_precondition','guard');
 const a=pins.stage.filter(r=>r.stage==='A');
 if(a.length!==1||a[0].state!=='open'||a[0].flip_generation==null||Number(a[0].generation)!==Number(a[0].flip_generation))throw refuse('recovery_precondition','stage_a');
 const b=pins.stage.filter(r=>r.stage==='B');
 if(b.some(r=>r.state!=='closed'||(r.flip_generation!==null&&r.flip_generation!==undefined)))throw refuse('recovery_precondition','stage_b');
 if(!pins.ratings||pins.ratings.mode!=='d1'||pins.ratings.cutover!=='open')throw refuse('recovery_precondition','ratings_authority');
 for(const [table,n] of Object.entries(counts))if(pins.counts?.[table]!==n)throw refuse('recovery_precondition','count of '+table);
 return true;
}

export async function recoverFromCapture(capture,accepted=ACCEPTED_AIR_906,{refOrder}={}){
 checkRecoveryPreconditions(capture,{counts:accepted.counts});
 const evidence=await recoverDiaryCommitment(capture.tables,accepted.pins,{refOrder});
 return {...evidence,capture:{pins:capture.pins,rowSets:capture.rowSets}};
}
