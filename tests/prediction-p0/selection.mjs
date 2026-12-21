// AIR-810: selection fixtures and the reference oracle of the computed selection of ADR 0245 decisions 3, 4 and 6 (owner decisions P2, Q1, F1, R2, M2, U1).
//
// STATUS: the oracle is a TEST ORACLE written from the accepted text. It evaluates every row (it is specification, not an indexed implementation) and counts what it touches in a
// ResourceMeter, so the cost of a naive reading is itself a measurement. P5 delivers the real planner and must give the same manifest on every scenario here.
// Everything that touches the Worker, D1 or R2 lives in the existing-facts test, not here.
import {DAY,HOUR,MIN,T0,rng,hashOf} from './det.mjs';

export const RETRY_BUDGET=10; // ADR 0152, unchanged: ten saved retryable attempts exclude a Film from automatic selection
export const ACTIVE={profileHash:'profile-a',schemaVersion:1,promptVersion:1};
export const CTX=Object.freeze({now:T0,...ACTIVE,retryBudget:RETRY_BUDGET,lidOnlyGateOpen:false,traversal:null});

// ---- Rows ---------------------------------------------------------------------------------------------------------------------------------------------------
// One Film as the planner sees its owning facts. A row never carries a stored lane, count, signature or queue position (decision 2: nothing is stored for selection).
export function row(id,spec={}){
 const {need='missing',cat='not_watched',watched=null,migration=false,hot=null,retry=null,recovery=null,staged=false,modelInput='ready',policyExclusion=null,lidOnly=false,
  source='catalog',retired=false,basisRole='generated_with',provenStale=null,basisDigest=undefined,basisCurrent:basisCurrentSpec=undefined,admitted=true,discoveredAt=T0-DAY*30,earliestStart=null,verdict='compatible',pointerOverride=null,fingerprintOverride,needAroseAt=T0-DAY,inputAvailableAt=T0-DAY*2}=spec;
 const basisCurrent=basisCurrentSpec??'basis-'+id;
 const present=need!=='missing'||recovery!==null||spec.present===true;
 const pointer=present?{state:'present',versionId:'v-'+id,boundFingerprintHash:'fp-'+id,profileHash:ACTIVE.profileHash,schemaVersion:ACTIVE.schemaVersion,promptVersion:ACTIVE.promptVersion,basisRole,provenStale,basisDigest:basisDigest!==undefined?basisDigest:(basisRole==='unknown_legacy'?null:(need==='refresh'?'basis-old-'+id:basisCurrent)),...(pointerOverride||{})}:(pointerOverride?{...pointerOverride}:null);
 const fingerprint=fingerprintOverride!==undefined?fingerprintOverride:(present?{hash:'fp-'+id,invalidated:false}:null);
 const isHot=cat==='hot'||hot!==null;
 return {filmId:id,discoveredAt:new Date(discoveredAt).toISOString(),admitted,retired,policyExclusion,lidOnly,modelInput,source,
  membership:cat==='watchlist'?'watchlist':null,
  watched:cat==='watched'?'true':(watched??'unknown'),
  hot:isHot?{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T0-HOUR,...(hot||{})}:null,
  earliestStart,
  pointer,fingerprint,verdict,migration,retry,staged,
  recovery:recovery?{active:true,deniedVersionId:'v-'+id,cohortAt:recovery.cohortAt??T0-DAY,expired:false,cohortMatches:true,...recovery}:null,
  basisCurrent,needAroseAt,inputAvailableAt};
}

// ---- Predicates ---------------------------------------------------------------------------------------------------------------------------------------------
export const exhausted=(r,ctx=CTX)=>Number.isInteger(r.retry?.attempts)&&r.retry.attempts>=ctx.retryBudget;
export const inBackoff=(r,ctx=CTX)=>Number.isFinite(r.retry?.retryAt)&&r.retry.retryAt>ctx.now;
export const recoveryDenied=r=>!!r.recovery&&r.recovery.active&&!r.recovery.expired&&r.recovery.cohortMatches&&!!r.pointer&&r.recovery.deniedVersionId===r.pointer.versionId;

// Decision 4. Unresolved and conflicting identities are not rows at all (AIR-775 owns them); `retired` is a redirect, not an eligible Film.
export function eligible(r,ctx=CTX){
 if(!r.admitted||r.retired)return false;
 if(r.policyExclusion==='documentary'||r.policyExclusion==='concert')return false;
 if(r.lidOnly&&!ctx.lidOnlyGateOpen)return false; // temporary exclusion (ADR 0217), activated by no card here
 return true;
}
// Ready candidate: eligible, model input available, not exhausted, not in backoff, not staged. Readiness is evaluated BEFORE ordering (Q1).
export const ready=(r,ctx=CTX)=>eligible(r,ctx)&&r.modelInput==='ready'&&!exhausted(r,ctx)&&!inBackoff(r,ctx)&&!r.staged;

// ADR 0245 B1 (decision 7): a basis is generated_with (the model input the version was generated from), observed_baseline (a digest observed later; it does NOT claim how the version was
// generated) or unknown_legacy (nothing recorded). Durable proven staleness is a separate fact that a later baseline never hides. An unknown legacy basis of an otherwise compatible
// prediction is NOT work (no mass regeneration); a generated or observed digest that differs from the current model input is work.
export function basisStale(r){
 const p=r.pointer;
 if(p.provenStale)return true;
 if(p.basisRole==='unknown_legacy')return false;
 return p.basisDigest!==r.basisCurrent;
}

// The necessary predicate (decision 3) may exclude a Film only when every authoritative input is present, equal and clean. An unknown legacy basis with no proof is NOT clean: it stays
// a candidate (`possibly`), while the exact verdict (`needsWork`) is null for a compatible prediction with no proven change, so nothing is regenerated for it.
export const basisUnknown=r=>r.pointer.basisRole==='unknown_legacy'&&!r.pointer.provenStale;

// Decision 3: a no-false-negative necessary condition over every authoritative freshness and work input; unknown counts as possibly needing work.
export function possiblyNeedsWork(r,ctx=CTX){
 const p=r.pointer;
 if(!p||p.state==='conflict')return true;
 if(!r.fingerprint||r.fingerprint.invalidated)return true;
 if(p.boundFingerprintHash!==r.fingerprint.hash)return true;
 if(p.profileHash!==ctx.profileHash||p.schemaVersion!==ctx.schemaVersion||p.promptVersion!==ctx.promptVersion)return true;
 if(basisStale(r)||basisUnknown(r))return true; // an UNKNOWN input counts as possibly needing work: it stays in the residual-check set
 if(recoveryDenied(r))return true;
 return false;
}
// The exact work class (the residual verdict is part of it). 'missing' | 'refresh' | null.
export function needsWork(r,ctx=CTX){
 const p=r.pointer;
 if(!p||p.state==='conflict')return 'missing';
 if(!r.fingerprint||r.fingerprint.invalidated||p.boundFingerprintHash!==r.fingerprint.hash||basisStale(r)||recoveryDenied(r))return 'refresh';
 if((p.profileHash!==ctx.profileHash||p.schemaVersion!==ctx.schemaVersion||p.promptVersion!==ctx.promptVersion)&&r.verdict==='stale')return 'refresh';
 return null;
}

// The three-valued watched state (decision 6, INV-5). Only explicit authoritative evidence gives true or false; everything else is unknown.
export function watchedState(read){
 if(!read)return 'unknown';
 if(read.kind==='watched_fact')return 'true';
 if(read.kind==='ratings_view_row'&&read.watched===0&&read.coverage==='complete')return 'false';
 return 'unknown'; // complete empty read, missing Diary entry, partial, unavailable, conflicting
}

// ---- Categories and order -----------------------------------------------------------------------------------------------------------------------------------
export const CATEGORY_ORDER=['hot','watchlist','not_watched','watched'];
export function categoryOf(r){
 if(r.hot&&(r.hot.rank===0||r.hot.rank===1))return 'hot';
 if(r.membership==='watchlist')return 'watchlist';
 return r.watched==='true'?'watched':'not_watched';
}
const num=v=>Number.isFinite(v)?v:Infinity;
const idOrder=(a,b)=>String(a.filmId).localeCompare(String(b.filmId),'en');
const hasPrediction=r=>r.pointer&&r.pointer.state==='present'?1:0; // 0 sorts first: a Film without a prediction before a refresh
// Inside Hot: the EXACT accepted order of `buildPredictionQueue` (src/enrichment.js), not a paraphrase.
export function hotCompare(a,b){
 const x=a.hot,y=b.hot;
 return x.rank-y.rank
  ||(x.rank===0?num(x.expiresInMs)-num(y.expiresInMs):0)
  ||Number(y.availableNow||y.availableToday)-Number(x.availableNow||x.availableToday)
  ||hasPrediction(a)-hasPrediction(b)
  ||Number(!!a.migration)-Number(!!b.migration)
  ||num(x.earliestStart)-num(y.earliestStart)
  ||(Date.parse(b.discoveredAt)||0)-(Date.parse(a.discoveredAt)||0)
  ||idOrder(a,b);
}
// F1 inside the other categories: missing before refresh, non-migration before migration, then earliest availability, discoveredAt descending, film.id.
// Category 3 orders proven false before unknown (U1) and applies the common order inside each group.
export function categoryCompare(a,b){
 const cat=categoryOf(a);
 if(cat==='hot')return hotCompare(a,b);
 if(cat==='not_watched'){const g=Number(a.watched!=='false')-Number(b.watched!=='false');if(g)return g;}
 return hasPrediction(a)-hasPrediction(b)
  ||Number(!!a.migration)-Number(!!b.migration)
  ||num(a.earliestStart)-num(b.earliestStart)
  ||(Date.parse(b.discoveredAt)||0)-(Date.parse(a.discoveredAt)||0)
  ||idOrder(a,b);
}
export const rankCompare=(a,b)=>CATEGORY_ORDER.indexOf(categoryOf(a))-CATEGORY_ORDER.indexOf(categoryOf(b))||categoryCompare(a,b);

// ---- Composition (R2, M2) -----------------------------------------------------------------------------------------------------------------------------------
export const recoverySlots=size=>Number.isInteger(size)&&size>=2?Math.max(1,Math.floor(2*size/5)):0; // floor(0.4 N) in integer arithmetic
export const migrationShare=slots=>Math.ceil(slots/2); // ceil(0.5 S)

// The recovery order: the owner's confirmation time of the cohort, then the ordinary order, then film.id.
const recoveryCompare=(a,b)=>(a.recovery.cohortAt-b.recovery.cohortAt)||rankCompare(a,b);

// compose(rows, size): the manifest of one run. `ctx.traversal` forces a typed non-exhausted ending ('resource_limited' | 'unknown') for the cases that need it.
// Returns {ids, recovery, ordinary, outcome:'filled'|'exhausted'|'resource_limited'|'unknown', unfilled, skippedMigration, unclassifiedTail}
export function compose(rows,size,ctx=CTX,meter=null){
 const count=name=>{if(meter)meter.count(name);};
 const readyRows=rows.filter(r=>{count('rows_evaluated');return ready(r,ctx);});
 const recovery=readyRows.filter(recoveryDenied).sort(recoveryCompare);
 const ordinary=readyRows.filter(r=>!recoveryDenied(r)&&needsWork(r,ctx)!==null).sort(rankCompare);
 const takenRecovery=[],takenOrdinary=[];
 for(const r of recovery.slice(0,recoverySlots(size)))takenRecovery.push(r.filmId);
 const slots=size-takenRecovery.length,cap=migrationShare(slots),skipped=[];let migration=0;
 for(const r of ordinary){
  if(takenOrdinary.length>=slots)break;
  if(r.migration){if(migration>=cap){skipped.push(r);continue;}migration++;}
  takenOrdinary.push(r.filmId);
 }
 const frontierEmpty=takenOrdinary.length<slots; // the ordinary traversal ended without filling every slot
 let outcome=takenRecovery.length+takenOrdinary.length>=size?'filled':'exhausted';
 if(frontierEmpty&&ctx.traversal)outcome=ctx.traversal; // resource_limited | unknown: never descends and never widens a share
 if(frontierEmpty&&(!ctx.traversal)){
  // work-conserving fill, only on a proven exhaustion: skipped migration in ranked order (M2), then remaining recovery in recovery order (R2)
  for(const r of skipped){if(takenOrdinary.length+takenRecovery.length>=size)break;takenOrdinary.push(r.filmId);}
  for(const r of recovery.slice(takenRecovery.length)){if(takenOrdinary.length+takenRecovery.length>=size)break;takenRecovery.push(r.filmId);}
  outcome=takenOrdinary.length+takenRecovery.length>=size?'filled':'exhausted';
 }
 const ids=[...takenRecovery,...takenOrdinary];
 return {ids,recovery:takenRecovery,ordinary:takenOrdinary,outcome,unfilled:size-ids.length,
  skippedMigration:skipped.map(r=>r.filmId).filter(id=>!ids.includes(id)),unclassifiedTail:outcome==='filled'};
}

// The age of ready work (decision 3): derived, nothing stored. ready_since is the latest of the need arising, the model input becoming available and the end of the last backoff.
export const readySince=r=>Math.max(r.needAroseAt??0,r.inputAvailableAt??0,r.retry?.retryAt??0);
export function waitingByCategory(rows,ctx=CTX){
 const out=Object.fromEntries(CATEGORY_ORDER.map(c=>[c,{waiting:0,oldestAgeMs:null}]));
 for(const r of rows){
  if(!ready(r,ctx)||needsWork(r,ctx)===null||recoveryDenied(r))continue;
  const cell=out[categoryOf(r)],age=ctx.now-readySince(r);
  cell.waiting++;cell.oldestAgeMs=cell.oldestAgeMs===null?age:Math.max(cell.oldestAgeMs,age);
 }
 return out;
}

// ---- Production-shaped synthetic catalog --------------------------------------------------------------------------------------------------------------------
// Proportions of the AIR-712 claims-known proxy of 29 November 2026 (a HISTORICAL, overinclusive proxy, not a live count): 13,629 Films, 391 Watchlist members, about 56% without a
// current prediction, 82 retry records, 447 Films with two authorized spellings. The data is synthetic and carries no production sample.
export const CENSUS_SHAPE=Object.freeze({films:13629,watchlist:391,pendingShare:7693/13629,retry:82,dualSpelling:447,source:'docs/evidence/prediction/air-712-census-2026-11-29.md'});
export function productionCatalog({films=CENSUS_SHAPE.films,seed=810}={}){
 const random=rng(seed),rows=[];
 const watchlistEvery=Math.round(films/CENSUS_SHAPE.watchlist);
 for(let n=1;n<=films;n++){
  const id='film:tmdb:'+n,spec={discoveredAt:T0-DAY*(1+random.int(600))};
  const roll=random.next();
  spec.need=random.chance(CENSUS_SHAPE.pendingShare)?'missing':(roll<.08?'refresh':null); // null: a present, fresh version
  const hotRoll=random.next();
  if(hotRoll<.012){spec.cat='hot';spec.hot={rank:random.chance(.4)?0:1,expiresInMs:random.int(24)*HOUR+HOUR,availableNow:random.chance(.6),availableToday:true,earliestStart:T0-random.int(72)*HOUR};}
  else if(n%watchlistEvery===0)spec.cat='watchlist';
  else spec.cat=random.chance(.25)?'watched':'not_watched';
  if(spec.cat==='not_watched'&&random.chance(.03))spec.watched='false';
  if(random.chance(.05))spec.migration=true;
  if(random.chance(.025))spec.policyExclusion=random.pick(['documentary','concert']);
  if(random.chance(.016))spec.lidOnly=true;
  if(random.chance(.03))spec.modelInput='unavailable';
  if(random.chance(CENSUS_SHAPE.retry/films))spec.retry=random.chance(.4)?{attempts:RETRY_BUDGET,retryAt:T0-DAY}:{attempts:1+random.int(5),retryAt:T0+random.int(6)*HOUR};
  if(random.chance(.003))spec.recovery={cohortAt:T0-random.int(5)*DAY};
  rows.push(row(id,spec));
 }
 return rows;
}
// A long run of rejected predecessors: `rejected` Films ahead in order whose residual verdict is compatible (the page evaluation rejects them), then `ready` Films that need work.
export function rejectedPrefixCatalog({rejected=600,ready=20}={}){
 const rows=[];
 for(let n=1;n<=rejected;n++){const r=row('film:tmdb:r'+String(n).padStart(4,'0'),{cat:'watchlist',need:'refresh',verdict:'compatible',earliestStart:T0-n});r.pointer.basisDigest=r.basisCurrent;r.pointer.profileHash='profile-old';rows.push(r);}
 for(let n=1;n<=ready;n++)rows.push(row('film:tmdb:w'+String(n).padStart(4,'0'),{cat:'not_watched',need:'missing',discoveredAt:T0-DAY*n}));
 return rows;
}

// ---- Scenarios ---------------------------------------------------------------------------------------------------------------------------------------------
const ids=list=>list.map(r=>r.filmId);
const R=(id,spec)=>row(id,spec);
const sc=(id,adr,description,rows,size,expected,extra={})=>({id,adr,description,rows,size,expected,...extra});

export const compositionScenarios=[
 sc('recovery_two_hot_ordinary_stale','§6 table row 1','More than 2 hot recovery candidates that are also ordinary-stale: R=2 recovery slots; the others are excluded from the ordinary fill; S=3 go to other ordinary work.',
  [R('rec1',{cat:'hot',need:'refresh',recovery:{cohortAt:T0-3*DAY}}),R('rec2',{cat:'hot',need:'refresh',recovery:{cohortAt:T0-2*DAY}}),R('rec3',{cat:'hot',need:'refresh',recovery:{cohortAt:T0-DAY}}),
   R('o1',{cat:'watchlist'}),R('o2',{cat:'watchlist'}),R('o3',{cat:'not_watched'}),R('o4',{cat:'watched'})],5,
  {ids:['rec1','rec2','o1','o2','o3'],recovery:['rec1','rec2'],outcome:'filled',excluded:['rec3']}),
 sc('recovery_mixed_with_migration','§6 table row 2','3 recovery candidates, 10 ordinary ready of which 4 migration (ranked first): R=2, S=3, migration at most ceil(1.5)=2; the third recovery candidate waits.',
  [R('rec1',{cat:'watchlist',need:null,recovery:{cohortAt:T0-3*DAY}}),R('rec2',{cat:'watchlist',need:null,recovery:{cohortAt:T0-2*DAY}}),R('rec3',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY}}),
   R('m1',{cat:'hot',migration:true,need:'refresh'}),R('m2',{cat:'hot',migration:true,need:'refresh'}),R('m3',{cat:'hot',migration:true,need:'refresh'}),R('m4',{cat:'hot',migration:true,need:'refresh'}),
   R('n1',{cat:'watchlist'}),R('n2',{cat:'watchlist'}),R('n3',{cat:'watchlist'})],5,
  {ids:['rec1','rec2','m1','m2','n1'],recovery:['rec1','rec2'],outcome:'filled',migrationTaken:2}),
 sc('lower_category_beats_residual_recovery','§6 table row 3','Lower-category non-recovery ready work takes the ordinary slots ahead of residual recovery; residual recovery is used only on proven ordinary exhaustion.',
  [R('rec1',{cat:'watchlist',need:null,recovery:{cohortAt:T0-3*DAY}}),R('rec2',{cat:'watchlist',need:null,recovery:{cohortAt:T0-2*DAY}}),R('rec3',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY}}),
   R('w1',{cat:'watched'}),R('w2',{cat:'watched'}),R('w3',{cat:'watched'})],5,
  {ids:['rec1','rec2','w1','w2','w3'],recovery:['rec1','rec2'],outcome:'filled'}),
 sc('n2_five_recovery_ordinary_ready','§6 table row 4','N=2, 5 recovery candidates, ordinary work ready: R=1, S=1: one recovery slot, one ordinary slot; no fallback.',
  [...[1,2,3,4,5].map(n=>R('rec'+n,{cat:'watchlist',need:null,recovery:{cohortAt:T0-(10-n)*DAY}})),R('o1',{cat:'not_watched'}),R('o2',{cat:'not_watched'})],2,
  {ids:['rec1','o1'],recovery:['rec1'],outcome:'filled'}),
 sc('only_recovery_exhausted','§6 table row 5','Only recovery: 4 recovery candidates, ordinary proven exhausted: 2 protected, then 2 by R2: 4 slots, 1 empty (nothing ready).',
  [1,2,3,4].map(n=>R('rec'+n,{cat:'watchlist',need:null,recovery:{cohortAt:T0-(10-n)*DAY}})),5,
  {ids:['rec1','rec2','rec3','rec4'],recovery:['rec1','rec2','rec3','rec4'],outcome:'exhausted',unfilled:1}),
 sc('only_recovery_resource_limited','§6 table row 6','Only recovery, ordinary traversal resource_limited: 2 protected; the rest are left unfilled and reported; no widening.',
  [1,2,3,4].map(n=>R('rec'+n,{cat:'watchlist',need:null,recovery:{cohortAt:T0-(10-n)*DAY}})),5,
  {ids:['rec1','rec2'],recovery:['rec1','rec2'],outcome:'resource_limited',unfilled:3},{ctx:{traversal:'resource_limited'}}),
 sc('only_recovery_unknown','§3 typed endings','A failed read (unknown) never widens the recovery share and never descends silently.',
  [1,2,3,4].map(n=>R('rec'+n,{cat:'watchlist',need:null,recovery:{cohortAt:T0-(10-n)*DAY}})),5,
  {ids:['rec1','rec2'],recovery:['rec1','rec2'],outcome:'unknown',unfilled:3},{ctx:{traversal:'unknown'}}),
 sc('only_migration','§6 table row 7','Only migration: 10 migration Films: S=5; the share 3 applies only while non-migration competes; with none, all 5 are migration (M2).',
  Array.from({length:10},(_,n)=>R('m'+String(n+1).padStart(2,'0'),{cat:'not_watched',migration:true,need:'refresh',discoveredAt:T0-DAY*(n+1)})),5,
  {ids:['m01','m02','m03','m04','m05'],outcome:'filled',migrationTaken:5}),
 sc('recovery_overlaps_migration','§6 table row 8','A recovery Film that is also migration counts as recovery, not in the migration share.',
  [R('rec1',{cat:'hot',migration:true,need:'refresh',recovery:{cohortAt:T0-DAY}}),R('m1',{cat:'hot',migration:true,need:'refresh'}),R('m2',{cat:'hot',migration:true,need:'refresh'}),R('n1',{cat:'watchlist'}),R('n2',{cat:'watchlist'}),R('n3',{cat:'watchlist'})],5,
  {ids:['rec1','m1','m2','n1','n2'],recovery:['rec1'],outcome:'filled',migrationTaken:2,note:'N=5: R=2 but one recovery candidate exists; S=4, share ceil(2)=2'}),
 sc('blocked_hot_backoff_cold_ready','§6 table row 9','Blocked: every Hot Film in backoff, one Cold Film ready: the Cold Film is taken (Q1). Today `queueLaneIds` returns the hot lane and the ready set is empty (amended by P2/Q1).',
  [R('h1',{cat:'hot',retry:{attempts:2,retryAt:T0+HOUR}}),R('h2',{cat:'hot',retry:{attempts:3,retryAt:T0+2*HOUR}}),R('cold',{cat:'not_watched'})],5,
  {ids:['cold'],outcome:'exhausted',unfilled:4},{amendsExisting:'queueLaneIds'}),
 sc('n1_ordinary_first','§6 table row 10','N=1, one ordinary ready and one recovery candidate: ordinary first (R=0); recovery only when no ordinary Film is ready.',
  [R('rec1',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY}}),R('o1',{cat:'watched'})],1,{ids:['o1'],outcome:'filled'}),
 sc('n1_recovery_only','§6 table row 10','N=1 with no ordinary ready Film: the recovery candidate (R2, ordinary proven exhausted).',
  [R('rec1',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY}})],1,{ids:['rec1'],outcome:'filled'}),
 sc('composition_counterexample','§15 composition counterexample','3 Hot migration and 5 Watched non-migration at N=5 select 3 Hot migration then 2 Watched; the migration share ceil(2.5)=3 is not exceeded; no eager evaluation of every intent.',
  [...[1,2,3].map(n=>R('hm'+n,{cat:'hot',migration:true,need:'refresh',hot:{earliestStart:T0-n*HOUR}})),...[1,2,3,4,5].map(n=>R('w'+n,{cat:'watched',discoveredAt:T0-DAY*n}))],5,
  {ids:['hm3','hm2','hm1','w1','w2'],outcome:'filled',migrationTaken:3}),
 sc('recovery_satisfied_not_a_candidate','§6 table row 12','A recovery candidate whose stored version moved on is satisfied: not a candidate, ordinary rules apply (the Film is fresh and takes no slot).',
  [R('rec1',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY,deniedVersionId:'v-older'}}),R('o1',{cat:'not_watched'})],5,
  {ids:['o1'],recovery:[],outcome:'exhausted',unfilled:4}),
 sc('recovery_expired_not_a_candidate','§6 decision 5 (ADR 0197 decision 2)','An expired intent or a cohort mismatch makes the Film satisfied, not a recovery candidate.',
  [R('rec_exp',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY,expired:true}}),R('rec_cohort',{cat:'watchlist',need:null,recovery:{cohortAt:T0-DAY,cohortMatches:false}}),R('o1',{cat:'not_watched'})],5,
  {ids:['o1'],recovery:[],outcome:'exhausted',unfilled:4}),
 sc('recovery_denial_of_fresh_version','§3 predicate: recovery denial of an otherwise fresh version','A recovery denial enters selection independently of staleness: the Film is otherwise fresh and still takes a protected slot.',
  [R('rec1',{cat:'watched',need:null,recovery:{cohortAt:T0-DAY}}),R('o1',{cat:'hot'})],5,
  {ids:['rec1','o1'],recovery:['rec1'],outcome:'exhausted',unfilled:3}),
];

// ---- Eligibility and readiness cases (decision 4) ---------------------------------------------------------------------------------------------------------
export const eligibilityCases=[
 {id:'no_rating_no_show_no_prediction',adr:'§15 no rating, no show, no prediction',spec:{cat:'not_watched',need:'missing'},expected:{eligible:true,ready:true,category:'not_watched',work:'missing'}},
 // B1 (decision 7): the basis roles drive selection; the baseline decision and a later edit are chained in the harness case `input:baseline_drives_selection`.
 {id:'b1_unknown_legacy_compatible_preserved',adr:'§7 B1 / §15 legacy version without basis',spec:{cat:'not_watched',need:null,basisRole:'unknown_legacy',verdict:'compatible'},expected:{eligible:true,ready:true,work:null,possibly:true}},
 {id:'b1_proven_stale_survives_equal_baseline',adr:'§7 B1 / §15 legacy version without basis',spec:{cat:'not_watched',need:null,basisRole:'observed_baseline',provenStale:'material_change_after_generation:synopsis',verdict:'compatible'},expected:{work:'refresh',possibly:true}},
 {id:'b1_observed_baseline_equal_not_work',adr:'§7 B1 / §15 legacy version without basis',spec:{cat:'not_watched',need:null,basisRole:'observed_baseline',verdict:'compatible'},expected:{work:null,possibly:false}},
 {id:'b1_later_edit_after_baseline_selects_without_epg',adr:'§7 B1 / §15 canonical metadata update with no EPG publication',spec:{cat:'not_watched',need:null,basisRole:'observed_baseline',basisDigest:'observed-digest-1',basisCurrent:'digest-after-edit',verdict:'compatible'},expected:{work:'refresh',possibly:true,category:'not_watched'}},
 {id:'b1_later_edit_after_unknown_legacy_is_not_provable',adr:'§7 B1 (an unknown basis has no digest to compare; staleness needs proof)',spec:{cat:'not_watched',need:null,basisRole:'unknown_legacy',basisCurrent:'digest-after-edit',verdict:'compatible'},expected:{work:null,possibly:true}},
 {id:'rated_only_admitted',adr:'§15 rated-only, retained, Diary-only, allowed admissions',spec:{cat:'watched',source:'rated_only',need:'missing'},expected:{eligible:true,ready:true,category:'watched',work:'missing'}},
 {id:'retained_admitted',adr:'§15 rated-only, retained, Diary-only, allowed admissions',spec:{cat:'not_watched',source:'retained',need:'missing'},expected:{eligible:true,ready:true,category:'not_watched',work:'missing'}},
 {id:'diary_only_admitted',adr:'§15 rated-only, retained, Diary-only, allowed admissions',spec:{cat:'watched',source:'diary_only',need:'missing'},expected:{eligible:true,ready:true,category:'watched',work:'missing'}},
 {id:'documentary_excluded',adr:'§15 documentary, concert, lid-only exclusion',spec:{policyExclusion:'documentary'},expected:{eligible:false,ready:false}},
 {id:'concert_excluded',adr:'§15 documentary, concert, lid-only exclusion',spec:{policyExclusion:'concert'},expected:{eligible:false,ready:false}},
 {id:'lid_only_temporarily_excluded',adr:'§4 lid-only (ADR 0217)',spec:{lidOnly:true},expected:{eligible:false,ready:false}},
 {id:'lid_only_gate_open',adr:'§4 lid-only exit (needs its own gate; hypothetical here)',spec:{lidOnly:true},ctx:{lidOnlyGateOpen:true},expected:{eligible:true,ready:true},hypothetical:true},
 {id:'model_input_unavailable',adr:'§4 model input unavailable',spec:{modelInput:'unavailable'},expected:{eligible:true,ready:false,note:'skipped without a retry attempt'}},
 {id:'retry_exhausted',adr:'§4 retry exhausted (ADR 0152)',spec:{retry:{attempts:RETRY_BUDGET,retryAt:T0-DAY}},expected:{eligible:true,ready:false}},
 {id:'retry_nine_not_exhausted',adr:'§4 retry exhausted (ADR 0152)',spec:{retry:{attempts:RETRY_BUDGET-1,retryAt:T0-DAY}},expected:{eligible:true,ready:true}},
 {id:'in_backoff',adr:'§6 ready candidate',spec:{retry:{attempts:3,retryAt:T0+HOUR}},expected:{eligible:true,ready:false}},
 {id:'staged',adr:'§6 ready candidate',spec:{staged:true},expected:{eligible:true,ready:false}},
 {id:'retired_redirect',adr:'§15 redirect, merge, retirement of a Film',spec:{retired:true},expected:{eligible:false,ready:false}},
 {id:'conflict_pointer_is_missing_work',adr:'§9 outcome unresolvable',spec:{need:null,present:true,pointerOverride:{state:'conflict'}},expected:{eligible:true,ready:true,work:'missing'}},
 {id:'missing_fingerprint_refresh',adr:'§3 predicate',spec:{need:null,present:true,fingerprintOverride:null},expected:{eligible:true,ready:true,work:'refresh',possibly:true}},
 {id:'invalidated_fingerprint_refresh',adr:'§3 predicate',spec:{need:null,present:true,fingerprintOverride:{hash:'fp-x',invalidated:true}},expected:{eligible:true,ready:true,work:'refresh',possibly:true}},
 {id:'hash_mismatch_refresh',adr:'§3 predicate: prediction-vs-fingerprint hash mismatch',spec:{need:null,present:true,fingerprintOverride:{hash:'fp-other',invalidated:false}},expected:{eligible:true,ready:true,work:'refresh',possibly:true}},
 {id:'profile_change_compatible_verdict',adr:'§3 residual verdict',spec:{need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'compatible'},expected:{eligible:true,ready:true,work:null,possibly:true,note:'possibly needs work, residual verdict says compatible: no work'}},
 {id:'profile_change_stale_verdict',adr:'§3 residual verdict',spec:{need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'stale'},expected:{eligible:true,ready:true,work:'refresh',possibly:true}},
 {id:'fully_clean',adr:'§3 predicate',spec:{need:null,present:true},expected:{eligible:true,ready:true,work:null,possibly:false}},
];

// ---- Watched state and U1 ranking cases -------------------------------------------------------------------------------------------------------------------
export const watchedCases=[
 {id:'watched_fact',read:{kind:'watched_fact'},expected:'true'},
 {id:'explicit_false',read:{kind:'ratings_view_row',watched:0,coverage:'complete'},expected:'false'},
 {id:'false_row_partial_coverage',read:{kind:'ratings_view_row',watched:0,coverage:'partial'},expected:'unknown'},
 {id:'complete_empty_read',read:{kind:'empty',coverage:'complete'},expected:'unknown',note:'absence of a watched fact is never proof of false'},
 {id:'missing_diary_entry',read:{kind:'diary_missing'},expected:'unknown'},
 {id:'unavailable',read:{kind:'unavailable'},expected:'unknown'},
 {id:'conflicting',read:{kind:'conflict'},expected:'unknown'},
 {id:'personal_outage',read:null,expected:'unknown'},
];
export const u1Scenario=sc('u1_ranking','§6 D-U = U1','Category 3 orders proven false, then unknown, then (category 4) proven true; each group by the common tie-break. Hot and Watchlist keep precedence.',
 [R('c4',{cat:'watched'}),R('u2',{cat:'not_watched',watched:'unknown',discoveredAt:T0-2*DAY}),R('f1',{cat:'not_watched',watched:'false',discoveredAt:T0-5*DAY}),R('u1',{cat:'not_watched',watched:'unknown',discoveredAt:T0-DAY}),R('wl',{cat:'watchlist'}),R('hot',{cat:'hot'})],6,
 {ids:['hot','wl','f1','u1','u2','c4'],outcome:'filled',unfilled:0});

// Outage: every non-Hot non-member Film is unknown and ordered by the common tie-break; no work is lost.
export function outageRows(n=6){return Array.from({length:n},(_,i)=>R('o'+String(i+1).padStart(2,'0'),{cat:'not_watched',watched:'unknown',discoveredAt:T0-DAY*(i+1)}));}

// ---- Hot order fixture (decision 6, "Hot order against code") -----------------------------------------------------------------------------------------------
// Mixed ranks, expiry, availability, prediction presence and migration. The existing-facts test compares the oracle against the order `buildPredictionQueue` produces.
export const hotOrderRows=()=>[
 // `earliestStart` is the show start that `predictionPriority` reads: rank 0 needs a start in [now-72h, now-48h] (available now, deadline start+72h within 24h), expiresInMs = start+72h-now.
 R('r1_late',{cat:'hot',need:'missing',hot:{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T0-2*HOUR}}),
 R('r0_far',{cat:'hot',need:'missing',hot:{rank:0,expiresInMs:20*HOUR,availableNow:true,availableToday:true,earliestStart:T0-52*HOUR}}),
 R('r0_near',{cat:'hot',need:'missing',hot:{rank:0,expiresInMs:3*HOUR,availableNow:true,availableToday:true,earliestStart:T0-69*HOUR}}),
 // A start 20 hours ahead falls on the next Madrid day: not available now, not available today.
 R('r1_not_yet',{cat:'hot',need:'missing',hot:{rank:1,expiresInMs:null,availableNow:false,availableToday:false,earliestStart:T0+20*HOUR}}),
 R('r1_refresh',{cat:'hot',need:'refresh',hot:{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T0-2*HOUR}}),
 R('r1_migration',{cat:'hot',need:'missing',migration:true,hot:{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T0-2*HOUR}}),
 R('r1_earliest',{cat:'hot',need:'missing',hot:{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T0-10*HOUR}}),
];

// ---- Scenario over two moments: new urgent work after a run does not starve (decision 3, §15 selection progress) ---------------------------------------------
export function newHotAfterRun(){
 const first=[...Array.from({length:6},(_,n)=>R('c'+(n+1),{cat:'not_watched',discoveredAt:T0-DAY*(n+1)}))];
 const urgent=R('urgent',{cat:'hot',hot:{rank:0,expiresInMs:2*HOUR,availableNow:true,availableToday:true,earliestStart:T0-HOUR}});
 return {first,second:[...first,urgent]};
}

export const idsOf=ids;


// ---- Target scenarios of §15 rows 14 and 30 that main does not deliver (P5) ----------------------------------------------------------------------------------
// DECLARATIVE: these are accepted obligations stated as expectations. They run only against an adapter that supplies `runScenario`; the oracle adapter does not, so they report
// not_delivered. P5 supplies the capability. Nothing here invents a resource ceiling.
const MEMO_INPUTS=['same_version_fingerprint_change','film_identity_change','profile_change','registry_change','feature_change','basis_change'];
export const selectionTargetScenarios=[
 ...MEMO_INPUTS.map(input=>({id:'memo_invalidation_'+input,adr:'§3 / §15 selection predicate and memo',description:'A change of "'+input+'" invalidates the memoized readiness verdict of the Film: it is recomputed on the next traversal and never served stale.',
  input:{memo:'cached_clean',change:input},expected:{memoInvalidated:true,recomputed:true,staleVerdictServed:false}})),
 {id:'dry_run_zero_writes',adr:'§15 selection progress and exhaustion',description:'A dry-run selection writes nothing: no queue row, no memo row, no progress cursor, no lease.',
  input:{mode:'dry_run',size:100},expected:{writes:0,statementsKnown:true}},
 {id:'filled_without_tail_scan_and_unclassified_reporting',adr:'§15 selection progress and exhaustion',description:'A filled manifest stops without scanning the tail of the catalog, and the Films that were not classified are reported as unclassified, never counted as clean.',
  input:{mode:'live',size:100,catalog:'production_shape'},expected:{outcome:'filled',tailScanned:false,unclassifiedReported:true,unclassifiedCountedAsClean:false}},
 {id:'no_missed_or_duplicated_ready_work_over_calls',adr:'§15 selection progress and exhaustion',description:'Across consecutive selection calls over a bounded keyset traversal no ready work is missed and none is selected twice before it is settled.',
  input:{calls:5,size:20,catalog:'production_shape'},expected:{missedReadyWork:0,duplicatedReadyWork:0,traversal:'bounded_keyset'}},
];
// The named plan evidence a P5 adapter must supply (one entry per operation, each with its plan lines). An empty list proves nothing and fails.
export const REQUIRED_QUERY_PLANS=Object.freeze(['hot_candidates','ready_work_by_category','pointer_by_film_id','held_stage_by_film_id']);
