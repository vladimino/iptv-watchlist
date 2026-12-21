// AIR-843 (ADR 0246 node I6b). The offline consumer inventory for the legacy ratings generation pin, plus the
// read-only operator report. This file lives under scripts/ on purpose: the inventory must name consumer files
// literally, and the dormancy text scans over src/ ban several of those path literals in Worker sources — keeping
// the data here leaves every such scan at full strength (no obfuscated filenames in src/). The seams themselves
// live in src/personal-consumer-exits.js; this module is imported by no Worker code.
//
// Every consumer of `ratings_domain_authority.generation` in src/ and scripts/, inventoried per consumer (one file
// may pin it several ways). Dispositions: `ported-i6b` — the inert seam exists in src/personal-consumer-exits.js
// and live adoption is gated by the stage flip (G3) or the tool's next gated run; `i6a` — the claim planner /
// aggregate exits of AIR-842, needed before Stage A; `retained-compat` — the consumer keeps pinning the compat
// generation until its own exit, and the bump outlives it until G5 (ADR 0246 decision 6.3); `bump-producer` — a
// writer of the bump itself. `indirect` entries reach the marker through `ratingsGate` and never name the table.
// tests/personal-consumer-exits.mjs proves this list covers the tree per file; per-consumer completeness inside an
// already-listed file is review's job, not the test's.
import {database} from '../src/film-person-authority.js';
import {readStageStatus} from '../src/personal-consumer-exits.js';

export const CONSUMER_INVENTORY=Object.freeze([
 {file:'src/worker.js',consumer:'letterboxdHandoverFacts status evidence (Watchlist + Ratings + control etags)',disposition:'ported-i6b',exit:'readHandoverStatus preserves every live segment and adds the Stage A marker segment; live adoption at G3 handover'},
 {file:'src/worker.js',consumer:'letterboxdHandoverGuards combined fence',disposition:'ported-i6b',exit:'combinedFenceStatements composes the Stage A pin into the complete live expression; the etag and compat pins retire only with the Stage C control rows (I5b) at G5'},
 {file:'src/worker.js',consumer:'viewIndexD1Version token segment r<generation>',disposition:'retained-compat',exit:'no safe replacement token exists today: COUNT+SUM(rev) collides under reassignment and floor-only commits (regression in tests/personal-consumer-exits.mjs D); a real exit must be defined and proven before G5'},
 {file:'src/ratings-d1.js',consumer:'ratingsGate ZIP preview generation source',disposition:'ported-i6b',exit:'capturePreview (one batch: marker, facts, floors) + checkPreviewToken; previewOutcomes proves outcome parity against the writer'},
 {file:'src/admin/letterboxd-archive.js',consumer:'lbaCompare preview re-read drift check',disposition:'ported-i6b',exit:'checkPreviewToken vocabulary maps ratings_domain_generation -> personal_facts_revision / personal_stage_generation; identity, coverage and the other preview fences remain the live preview\'s',indirect:true},
 {file:'src/ratings-d1.js',consumer:'authorityWhere/FENCE_SQL fences and the generation bump of the legacy writers',disposition:'retained-compat',exit:'retires with the legacy writers at G5'},
 {file:'src/canonical-letterboxd-claim.js',consumer:'canonical claim write gate',disposition:'i6a',exit:'AIR-842 claim planner reads lineage and Film claims, not the generation pin'},
 {file:'src/personal-claim-planner.js',consumer:'names the legacy marker only to state the exit (no generation pin is read)',disposition:'i6a',exit:'AIR-842 delivered the planner; nothing to retire here'},
 {file:'src/letterboxd-claim-backfill.js',consumer:'claim backfill gate',disposition:'i6a',exit:'AIR-842'},
 {file:'src/film-aggregate.js',consumer:'RATINGS_HEAD_SQL / RATINGS_AFTER_SQL consistency probes',disposition:'i6a',exit:'AIR-842 aggregate reads Personal rows in one batch'},
 {file:'src/prediction-d1.js',consumer:'cross-domain generation pin in the prediction batch',disposition:'retained-compat',exit:'the prediction domain\'s own exit; the bump outlives it until G5'},
 {file:'src/letterboxd-admission-documents-import.js',consumer:'legacy admission import bump',disposition:'retained-compat',exit:'retires with the legacy writers at G5'},
 {file:'src/personal-facts.js',consumer:'compat bump of the new fact writer',disposition:'bump-producer',exit:'bump retires at G5, when no retained-compat consumer remains'},
 {file:'src/personal-reassignment.js',consumer:'compat bump of merge/split',disposition:'bump-producer',exit:'bump retires at G5, when no retained-compat consumer remains'},
 {file:'src/personal-control.js',consumer:'compat bump of the Stage C control writers',disposition:'bump-producer',exit:'bump retires at G5, when no retained-compat consumer remains'},
 {file:'src/personal-stage-c-route.js',consumer:'compat bump of the Stage C Worker route',disposition:'bump-producer',exit:'bump retires at G5, when no retained-compat consumer remains'},
 {file:'src/personal-stage-b-route.js',consumer:'compat bump of the Stage B Worker route',disposition:'bump-producer',exit:'bump retires at G5, when no retained-compat consumer remains'},
 {file:'src/personal-baseline-stage-a-cutover.js',consumer:'Stage A flip pins the ratings generation and bumps it once in the same batch (AIR-903)',disposition:'bump-producer',exit:'the flip bump is the compat bump of decision 6.3; it retires at G5 with the other bump producers'},
 {file:'scripts/letterboxd-claim-historical-production.mjs',consumer:'historical claim production gate',disposition:'i6a',exit:'AIR-842; the script itself is a gated production operator'},
 {file:'scripts/letterboxd-admission-cutover-production.mjs',consumer:'admission cutover operator assertions',disposition:'retained-compat',exit:'legacy cutover tooling, retired with the legacy authority'},
 {file:'scripts/ratings-domain-production.mjs',consumer:'ratings domain operator preflight',disposition:'retained-compat',exit:'retired at G5 with the ratings documents'},
 {file:'scripts/letterboxd-inferred-pair-repair.mjs',consumer:'repair guard pin',disposition:'retained-compat',exit:'one-off operator writer; pin retires with the bump at G5'},
 {file:'scripts/prediction-alias-census.mjs',consumer:'census marker read',disposition:'ported-i6b',exit:'operatorReport/readStageStatus replacement read'},
 {file:'scripts/view-index-d1-export.mjs',consumer:'export marker read',disposition:'retained-compat',exit:'same retained pin as the view-index version token; no safe replacement token exists today'},
 {file:'scripts/film-aggregate-activation-preflight-production.mjs',consumer:'activation preflight personal section',disposition:'ported-i6b',exit:'readStageStatus replacement read; adoption at aggregate activation (I6a/G)'},
 {file:'scripts/letterboxd-claim-cohort-preflight.mjs',consumer:'cohort preflight table lists and stand-in wipe',disposition:'retained-compat',exit:'dev/test stand-in infrastructure; retires with the legacy tables'},
 {file:'scripts/local-d1.mjs',consumer:'local stand-in marker seeding',disposition:'retained-compat',exit:'dev-only stand-in; retires with the legacy tables'},
 {file:'scripts/footer-memory-profile.mjs',consumer:'generated dev profile marker SQL',disposition:'retained-compat',exit:'dev fixture; retires with the legacy tables'},
 {file:'scripts/discovery-production.mjs',consumer:'production prerequisite table list and marker check',disposition:'retained-compat',exit:'retires at G5 with the legacy tables'},
 {file:'scripts/watchlist-authority-production.mjs',consumer:'OTHER_MARKERS untouched-marker assertion',disposition:'retained-compat',exit:'asserts other domains do not move; the ratings entry retires at G5'},
 {file:'src/personal-baseline-freeze.js',consumer:'G2 freeze stability read: the authority generation read before and after one frozen export (AIR-902)',disposition:'retained-compat',exit:'one-off G2 tooling; retires after the G3 flip and the stage retirements, it never writes the pin'},
 {file:'src/personal-baseline-import.js',consumer:'G2 import guard: the legacy ratings authority must be d1/open inside every atomic baseline batch; the generation is never pinned (AIR-902)',disposition:'retained-compat',exit:'one-off G2 tooling; retires after the G3 flip and the stage retirements, it never writes the authority'},
 {file:'src/personal-control-freeze.js',consumer:'G2 Stage C freeze stability read: the ratings authority generation read before and after one frozen control export (AIR-911)',disposition:'retained-compat',exit:'one-off G2 Stage C tooling; retires after the Stage C flip and the stage retirements, it never writes the pin'},
 {file:'src/personal-control-import.js',consumer:'G2 Stage C import guard: the legacy ratings authority must be d1/open inside every atomic control batch; the generation is never pinned (AIR-911)',disposition:'retained-compat',exit:'one-off G2 Stage C tooling; retires after the Stage C flip and the stage retirements, it never writes the authority'},
 {file:'src/personal-diary-freeze.js',consumer:'G2 Stage B freeze stability read: the ratings authority generation read before and after one frozen Diary export (AIR-906)',disposition:'retained-compat',exit:'one-off G2 Stage B tooling; retires after the Stage B flip and the stage retirements, it never writes the pin'},
 {file:'src/personal-diary-import.js',consumer:'G2 Stage B import guard: the legacy ratings authority must be d1/open inside every atomic Diary batch; the generation is never pinned (AIR-906)',disposition:'retained-compat',exit:'one-off G2 Stage B tooling; retires after the Stage B flip and the stage retirements, it never writes the authority'},
 {file:'scripts/personal-baseline-production.mjs',consumer:'G2 operator seam: reads the ratings authority (mode, cutover, generation recorded, not pinned) before every write batch and after the run (AIR-902)',disposition:'retained-compat',exit:'one-off G2 tooling; retires with the G2 import after the G3 flip, it only reads the authority'},
 {file:'scripts/personal-diary-production.mjs',consumer:'G2 Stage B operator seam: reads the ratings authority (mode, cutover, generation recorded, not pinned) before every write batch and after the run (AIR-906)',disposition:'retained-compat',exit:'one-off G2 Stage B tooling; retires with the G2 Diary import after the Stage B flip, it only reads the authority'},
 {file:'src/personal-control-cutover.js',consumer:'Stage C flip pins the ratings generation and bumps it once in the same batch (AIR-912)',disposition:'bump-producer',exit:'the flip bump is the compat bump of decision 6.3; it retires at G5 with the other bump producers'},
 {file:'src/personal-diary-cutover.js',consumer:'Stage B flip pins the ratings generation and bumps it once in the same batch (AIR-907)',disposition:'bump-producer',exit:'the flip bump is the compat bump of decision 6.3; it retires at G5 with the other bump producers'},
 {file:'scripts/personal-stage-a-production.mjs',consumer:'G3 operator seam: records the Stage A preimage and the ratings generation before the flip and reads both back after an uncertain answer (AIR-903)',disposition:'retained-compat',exit:'one-off G3 operator; the flip bump itself lives in personal-baseline-stage-a-cutover.js, this script only reads the two counters'},
 {file:'scripts/personal-control-production.mjs',consumer:'G3 Stage C operator seam: records the Stage C preimage and the ratings generation before the flip and reads both back after an uncertain answer (AIR-912)',disposition:'retained-compat',exit:'one-off G3 operator; the flip bump itself lives in personal-control-cutover.js, this script only reads the two counters'},
 {file:'scripts/personal-diary-cutover-production.mjs',consumer:'G3 Stage B operator seam: records the Stage B preimage and the ratings generation before the flip and reads both back after an uncertain answer (AIR-907)',disposition:'retained-compat',exit:'one-off G3 operator; the flip bump itself lives in personal-diary-cutover.js, this script only reads the two counters'},
 {file:'scripts/watchlist-bootstrap-production.mjs',consumer:'bootstrap marker assertions',disposition:'retained-compat',exit:'retires with the legacy tables'},
 {file:'scripts/letterboxd-sync-control-production.mjs',consumer:'OTHER_MARKERS untouched-marker assertion',disposition:'retained-compat',exit:'see watchlist-authority-production'},
].map(entry=>Object.freeze(entry)));

// The read-only operator report: the replacement read for the census/preflight marker reads, plus the exit
// accounting that says why the compat bump is still alive. SELECTs only; the legacy generation is reported for
// information (it remains the pin of every retained-compat consumer) and is never treated as Personal authority.
export async function operatorReport(env){
 const stages={};
 for(const stage of ['A','B','C'])stages[stage]=await readStageStatus(env,{stage});
 let compat={state:'unavailable',reason:'personal_unavailable'};
 const db=database(env);
 if(db&&typeof db.prepare==='function'){
  try{
   const row=await db.prepare('SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1').bind().first();
   compat=row?{state:'observed',mode:row.mode,cutover:row.cutover,generation:Number(row.generation)}:{state:'unavailable',reason:'marker_absent'};
  }catch(error){if(!/no such table|no such column/i.test(String(error?.cause?.message??error?.message??error)))compat={state:'unavailable',reason:'personal_unavailable'};}
 }
 const byDisposition={};
 for(const entry of CONSUMER_INVENTORY)byDisposition[entry.disposition]=(byDisposition[entry.disposition]||0)+1;
 const bumpRequired=CONSUMER_INVENTORY.some(entry=>entry.disposition!=='ported-i6b');
 return {stages,compat,exits:{total:CONSUMER_INVENTORY.length,byDisposition,bumpRequired,bumpRetiresWhen:bumpRequired?'every retained-compat and i6a exit, and the stage retirements (ADR 0246 G5)':'no consumer pins the legacy generation'}};
}
