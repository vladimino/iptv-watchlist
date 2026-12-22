// AIR-842 (ADR 0246 node I6a, decisions 5 and 6.3/14). The FilmAggregate `personal` section once the Stage A flip is recorded: the section of the unified Film read
// (ADR 0216) built from the indexed relational Personal rows (`personal_fact` by `film_id`) instead of the `ratings_view` overlay and the
// candidate-discovery walk. `PersonalStageA.aggregatePersonal` (src/personal-stage-a-route.js) routes to it by the stage marker; there is
// never a dual-read and never a fallback: a caller routes by the one authority the stage marker names, and this reader refuses (typed
// `unavailable`) whenever Stage A is not open at its flip generation. The compat generation is not read here at all: that is the exit of
// decision 6.3 ("the aggregate reads Personal rows in one D1 batch"). The token below is over the Personal rows and the stage marker themselves.
//
// Shape and bounds, mirroring the aggregate's own section discipline so Stage A wiring is mechanical:
//   * ONE statement (`PERSONAL_AGGREGATE_SQL`) captures the Stage A/B markers, the Film's fact rows (kind, value, rev, observation identity) and
//     its open-observation level in a single snapshot — the relational twin of the aggregate sections' one-statement captures. It is a primary-key
//     point lookup on `film_id` (plus the indexed open-observation lookup over the Film's verified claims): no alias set, no candidate walk, no
//     `json_each` list, no resolver — the caller hands over the already-resolved survivor `film_id`, and this module resolves nothing.
//   * The typed three-valued read of AIR-836 (`deriveFilm`) is reused, not re-derived: facts, coverage (`complete`/`partial`/`conflict`/
//     `unavailable`) and `history_migration_pending` all come from that one derivation, so this exit cannot drift from the typed reader I2
//     consumes. A stage that is not open, a moved marker generation or an absent schema is `unavailable` with the typed reason and NO fact is
//     exposed (one authority at a time).
//   * `after()` re-reads the same statement (the aggregate's E1 fence): any movement — a concurrent fact write, a new open observation or a moved
//     marker — makes the confirm false and the caller answers this section — only this section — `unavailable`/`generation_moved`, exactly the
//     live aggregate's per-section rule. The statement is a plain SELECT and writes nothing (no read-time repair, no attribution).
//
// Contract: the aggregate reference (the `personal` section row and its Stage A replacement), docs/reference/data/d1-schema.md.
import {database} from './film-person-authority.js';
import {deriveFilm,markerState} from './personal-facts.js';
import {sha256Hex} from './sha256-sync.js';

// The aggregate sections' token encoding (`'sha256:'` + SHA-256 of the canonical JSON), computed here rather than imported: no module outside
// the aggregate's closed importer set imports the aggregate module, and this dormant exit keeps that invariant.
const digestOf=value=>'sha256:'+sha256Hex(JSON.stringify(value));

export const PERSONAL_AGGREGATE_SOURCE='d1:personal_fact';
// One snapshot: markers, facts and the open level, for ONE already-resolved Film. The open level is the same indexed join the typed reader makes
// (verified claims only: trusted=1 AND conflicting=0), reduced to the one Film by its primary key on both sides.
export const PERSONAL_AGGREGATE_SQL="SELECT (SELECT json_object('stage',stage,'state',state,'generation',generation,'flipGeneration',flip_generation) FROM personal_stage WHERE stage='A') AS markerA,"
 +" (SELECT json_object('stage',stage,'state',state,'generation',generation,'flipGeneration',flip_generation) FROM personal_stage WHERE stage='B') AS markerB,"
 +"(SELECT json_group_array(json_array(kind,value,observed_at,source,source_ref,observation_id,rev)) FROM (SELECT kind,value,observed_at,source,source_ref,observation_id,rev FROM personal_fact WHERE film_id=? ORDER BY kind)) AS facts,"
 +"COALESCE((SELECT MAX(CASE o.status WHEN 'conflict' THEN 2 ELSE 1 END) FROM film_external_id e JOIN personal_source_observation o ON o.claimed_scheme=e.scheme AND o.claimed_value=e.value AND o.status IN ('pending','conflict') WHERE e.film_id=? AND e.trusted=1 AND e.conflicting=0),0) AS openLevel";
const NO_TABLE=/no such table|no such column/i;
const json=value=>value==null?null:typeof value==='string'?JSON.parse(value):value;
const list=value=>{const parsed=json(value);if(parsed==null)return [];if(!Array.isArray(parsed))throw new Error('personal_aggregate_malformed');return parsed;};

// One captured row -> the typed read of AIR-836 (through its one derivation) plus the raw material of the consistency token. Throws only on a
// malformed capture; the caller maps every failure to this section's typed `unavailable`, never to another section.
export function personalReadFromRow(filmId,row){
 const markerRow=json(row.markerA)?{stage:'A',state:json(row.markerA).state,generation:json(row.markerA).generation,flip_generation:json(row.markerA).flipGeneration}:null;
 const markerBRow=json(row.markerB)?{stage:'B',state:json(row.markerB).state,generation:json(row.markerB).generation,flip_generation:json(row.markerB).flipGeneration}:null;
 const a=markerState(markerRow),b=markerState(markerBRow);
 const history=b.open?{state:'complete'}:{state:'partial',reason:'history_migration_pending'};
 const facts={};
 for(const item of list(row.facts)){
  const [kind,value,observedAt,source,sourceRef,observationId,rev]=item;
  if(kind!=='rating'&&kind!=='watched')throw new Error('personal_aggregate_malformed');
  facts[kind]={kind,value,observed_at:observedAt,source,source_ref:sourceRef,observation_id:observationId,rev:Number(rev)};
 }
 const tokenMaterial={markerA:markerRow,markerB:markerBRow,facts:list(row.facts),openLevel:Number(row.openLevel)};
 if(!a.open)return {read:deriveFilm(filmId,{},{state:'unavailable',reason:a.reason},history),tokenMaterial,stageGeneration:null};
 const level=Number(row.openLevel);
 const coverage=level>=2?{state:'conflict',reason:'source_conflict'}:level===1?{state:'partial',reason:'open_source_observation'}:{state:'complete'};
 return {read:deriveFilm(filmId,facts,coverage,history),tokenMaterial,stageGeneration:a.generation};
}

// The aggregate `personal` section of one typed read. Field statuses keep the live section's vocabulary (`present` for a stated value — watched
// false included, it is a stated value here, not an absence of evidence — `absent` for the explicit none rating, `unknown` only where the typed
// read itself is unknown); the section `status` follows the ADR 0246 coverage, because under complete coverage an unknown kind is a determinate
// typed answer, not a partial read. `consumed`/`firstWatchCandidate` are the typed read's own presentation terms, carried for the I2 consumers.
export function personalSectionFromRead(read,token){
 const field=fact=>{
  if(fact.state==='known')return {status:'present',value:fact.value};
  if(fact.state==='none')return {status:'absent'};
  return {status:'unknown'};
 };
 const status=read.coverage.state==='conflict'?'conflict':read.coverage.state==='partial'?'partial':'present';
 return {
  status,
  source:PERSONAL_AGGREGATE_SOURCE,
  token,
  fields:{watched:field(read.watched),rating:field(read.rating)},
  consumed:read.consumed,
  firstWatchCandidate:read.firstWatchCandidate,
  coverage:read.coverage.state==='complete'?{state:'complete',token}:{...read.coverage,token},
  diary:read.history.state==='complete'?{status:'complete'}:{status:'unavailable',reason:'history_migration_pending'},
 };
}
// AIR-649: the same capture for a caller that sends it inside its own D1 batch (the Film page), and the pure page section of its row. One snapshot, so there is no `after()` here.
// `watched` and `rating` are typed, never bare: a missing fact is {state:'unknown'}, only the explicit "no rating" is {state:'absent'}. A closed stage exposes no fact.
export const personalFilmStatement=filmId=>[PERSONAL_AGGREGATE_SQL,[filmId,filmId]];
export function personalFilmSection(filmId,row){
 const {read}=personalReadFromRow(filmId,row);
 const field=fact=>fact.state==='known'?{state:'present',value:fact.value}:{state:fact.state==='none'?'absent':'unknown'};
 const {state,reason}=read.coverage,coverage=reason?{state,reason}:{state};
 const watched=field(read.watched),rating=field(read.rating);
 if(state!=='complete')return {state,watched,rating,coverage,reason};
 return watched.state==='unknown'&&rating.state==='unknown'?{state:'unknown',watched,rating,coverage,reason:'no_recorded_fact'}:{state:'present',watched,rating,coverage};
}
const unavailableSection=(reason,extra={})=>({status:'unavailable',reason,token:null,tokenStatus:'unavailable',coverage:{state:'unavailable',reason},diary:{status:'unavailable',reason:'history_migration_pending'},...extra});

// Runs the one capture statement through a D1 binding (the raw binding, or the aggregate's counted binding — the statement is a plain SELECT
// behind no WITH, so the counted binding serves it unchanged and charges it to the request budget). Never throws: -> {section, after} with the
// section already built from the capture, or a typed `unavailable` section (fail closed: a missing schema, a closed/moved stage or a malformed
// row exposes no fact). `after()` re-reads the statement and reports whether the capture still stands; the aggregate wiring answers
// `unavailable`/`generation_moved` for this section only when it does not.
export async function readPersonalAggregateSection(db,filmId){
 if(typeof filmId!=='string'||!/^film:[^\s]{1,190}$/.test(filmId))return {section:unavailableSection('invalid_film_id')};
 const capture=async()=>{
  const rows=(await db.prepare(PERSONAL_AGGREGATE_SQL).bind(filmId,filmId).all()).results||[];
  if(rows.length!==1)throw new Error('personal_aggregate_malformed');
  return rows[0];
 };
 let first;
 try{first=personalReadFromRow(filmId,await capture());}
 catch(error){
  const text=String(error?.cause?.message??error?.message??error);
  const reason=error?.code==='budget_exceeded'||/budget_exceeded/.test(text)?'budget_exceeded':NO_TABLE.test(text)?'schema_absent':'personal_unavailable';
  return {section:unavailableSection(reason)};
 }
 if(first.read.coverage.state==='unavailable'){
  // The capture is still fenced by `after` consumers if they keep it; an unavailable answer carries no token to fence.
  return {section:unavailableSection(first.read.coverage.reason)};
 }
 const token={stageGeneration:first.stageGeneration,digest:digestOf(first.tokenMaterial)};
 const section=personalSectionFromRead(first.read,token);
 const before=digestOf(first.tokenMaterial);
 const after=async()=>{
  try{return digestOf(personalReadFromRow(filmId,await capture()).tokenMaterial)===before;}
  catch{return false;}
 };
 return {section,after};
}

// Convenience for a standalone caller (the offline fixtures, a future route): capture + confirm in one call. A movement between the two reads —
// a concurrent write, an open observation arriving, a marker move — is this section `unavailable`/`generation_moved`, never a torn answer.
export async function readPersonalAggregate(env,filmId){
 const db=database(env);
 if(!db||typeof db.prepare!=='function')return unavailableSection('personal_unavailable');
 const {section,after}=await readPersonalAggregateSection(db,filmId);
 if(!after)return section;
 return await after()?section:unavailableSection('generation_moved');
}
