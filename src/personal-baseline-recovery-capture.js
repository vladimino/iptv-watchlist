// AIR-903 (ADR 0246 G3 input). OFFLINE and INERT: the read-only CAPTURE of the five Personal baseline tables that feeds `recoverBaselineCommitment`.
// Nothing here runs against production by itself; a future owner-gated L0 operation (the baseline operator's `--recovery-capture` command)
// supplies a read-only database handle. Every statement is a SELECT (the same guard as the freeze); the paged reads are keyset-ordered over the
// primary key so a page boundary can never skip or repeat a row.
//
// Two passes. The tables are read twice with the pins (counts, guard, stage, ratings mode and cutover) read before and after. The capture is accepted only when
// both passes and both pin reads agree exactly; the ratings GENERATION is recorded but never compared (legacy writers keep moving it and the baseline tables are
// not theirs). Any difference is `capture_unstable`, a count that disagrees with its own rows is `capture_inconsistent`.
//
// Preconditions (`checkRecoveryPreconditions`): the guard is the singleton 1/1, Stage A has no row or a closed never-flipped one, the legacy ratings authority is d1/open,
// and the table counts equal the counts of the accepted AIR-902 package. The accepted commitment itself is the recorded envelope below, a reviewed constant,
// never an input of the capture; a rowset that does not reproduce it is a typed refusal (recoverBaselineCommitment), never an accepted state.
import {FREEZE_READS,isReadOnlyStatement,one,all,pages,rowSetDigest,READ_PAGE} from './personal-baseline-freeze.js';
import {canonicalJson} from './personal-baseline.js';
import {PersonalImportError} from './personal-baseline-import.js';
import {RECOVERY_TABLES,recoverBaselineCommitment} from './personal-baseline-recovery.js';

const refuse=(code,detail)=>new PersonalImportError(code,detail);

// The accepted AIR-902 envelope (Controller final acceptance, 15.12.2026; counts 3954+0+1856+0+2281 = 8091 rows in 209 chunks).
export const ACCEPTED_AIR_902=Object.freeze({
 pins:Object.freeze({
  planDigest:'15d08c103172da574c3cd41a20f887615534981b8ecede24521300634e754d33',
  manifestId:'air-902-freeze-2026-12-15',
  manifestDigest:'dba0be548e54766e83bb5f5297114ff924442749377b3bc516900ff138142fb9',
  at:'2026-12-15T08:36:07.000Z',
  chunkStatements:40,
  packageDigest:'929e976fa0f4b37c828246c6a31a0f5f3257ce8eed494739d03830cd502087fa',
  chunks:209,rows:8091,
 }),
 counts:Object.freeze({personal_fact:3954,personal_floor:0,personal_rating_history:1856,personal_source_observation:0,personal_lineage:2281}),
});

const KEYS={
 personal_fact:['film_id','kind'],personal_floor:['film_id','kind'],personal_rating_history:['event_id'],
 personal_source_observation:['source_key','kind','observation_id'],personal_lineage:['legacy_key'],
};
// (k1>? OR (k1=? AND (k2>? OR (k2=? AND k3>?)))) for an n-column key
const after=cols=>cols.length===1?cols[0]+'>?':'('+cols[0]+'>? OR ('+cols[0]+'=? AND '+after(cols.slice(1))+'))';
const afterParams=(cols,a)=>cols.length===1?[a[cols[0]]]:[a[cols[0]],a[cols[0]],...afterParams(cols.slice(1),a)];
const firstCursor=cols=>Object.fromEntries(cols.map(c=>[c,'']));

export const RECOVERY_READS=Object.freeze({
 ratings:FREEZE_READS.authority,
 claimAuthority:FREEZE_READS.claimAuthority,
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
 return {ratings,claimAuthority:await one(db,RECOVERY_READS.claimAuthority()),guard:await all(db,RECOVERY_READS.guard()),stage:await all(db,RECOVERY_READS.stage()),counts};
}
export const stable=pins=>({ratings:pins.ratings&&{mode:pins.ratings.mode,cutover:pins.ratings.cutover},claimAuthority:pins.claimAuthority,guard:pins.guard,stage:pins.stage,counts:pins.counts});
async function readTables(db,pageSize){
 const out={};
 for(const table of Object.keys(RECOVERY_TABLES)){
  const cols=KEYS[table];
  out[table]=await pages(db,(cursor,limit)=>RECOVERY_READS.page(table,cursor??null,limit),r=>Object.fromEntries(cols.map(c=>[c,r[c]])),pageSize);
 }
 return out;
}
const setsOf=async tables=>Object.fromEntries(await Promise.all(Object.entries(tables).map(async([t,rows])=>[t,await rowSetDigest(rows)])));

export async function collectRecoveryCapture(db,{pageSize=READ_PAGE}={}){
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

// A complete, correctly shaped pin image: nothing is defaulted, so a deleted or malformed field is a typed refusal and never a silent pass or an untyped TypeError.
// Ratings generation is checked for shape only (legacy writers keep moving it); it is never compared.
const isInt=v=>Number.isInteger(v)&&v>=0;
const isAuth=a=>!!a&&typeof a==='object'&&!Array.isArray(a)&&typeof a.mode==='string'&&typeof a.cutover==='string'&&isInt(a.generation);
export function validatePinImage(pins,side='before'){
 const bad=what=>refuse('recovery_precondition','pin image '+side+': '+what);
 if(!pins||typeof pins!=='object'||Array.isArray(pins))throw bad('missing');
 if(!isAuth(pins.ratings))throw bad('ratings');
 if(!isAuth(pins.claimAuthority))throw bad('claimAuthority');
 if(!Array.isArray(pins.guard)||pins.guard.some(r=>!r||typeof r!=='object'))throw bad('guard');
 if(!Array.isArray(pins.stage)||pins.stage.some(r=>!r||typeof r!=='object'||typeof r.stage!=='string'||typeof r.state!=='string'||!isInt(r.generation)||!(r.flip_generation===null||isInt(r.flip_generation))))throw bad('stage');
 if(!pins.counts||typeof pins.counts!=='object')throw bad('counts');
 for(const table of Object.keys(RECOVERY_TABLES))if(!isInt(pins.counts[table]))throw bad('count of '+table);
 return true;
}

export function checkRecoveryPreconditions(capture,{counts=ACCEPTED_AIR_902.counts}={}){
 const pins=capture?.pins?.before;
 if(!pins)throw refuse('recovery_precondition','pins');
 validatePinImage(pins,'before');
 const guard=pins.guard;
 if(!Array.isArray(guard)||guard.length!==1||Number(guard[0].id)!==1||Number(guard[0].ok)!==1)throw refuse('recovery_precondition','guard');
 const a=pins.stage.filter(r=>r.stage==='A');
 if(pins.stage.length!==a.length||a.some(r=>r.state!=='closed'||r.flip_generation!==null&&r.flip_generation!==undefined))throw refuse('recovery_precondition','stage');
 if(!pins.ratings||pins.ratings.mode!=='d1'||pins.ratings.cutover!=='open')throw refuse('recovery_precondition','ratings_authority');
 for(const [table,n] of Object.entries(counts))if(pins.counts?.[table]!==n)throw refuse('recovery_precondition','count of '+table);
 return true;
}

// Capture -> typed evidence. `accepted` is the reviewed constant by default; a test may pass a scratch envelope.
export async function recoverFromCapture(capture,accepted=ACCEPTED_AIR_902){
 checkRecoveryPreconditions(capture,{counts:accepted.counts});
 const evidence=await recoverBaselineCommitment(capture.tables,accepted.pins);
 return {...evidence,capture:{pins:capture.pins,rowSets:capture.rowSets}};
}
