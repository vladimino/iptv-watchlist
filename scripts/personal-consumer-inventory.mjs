// AIR-843 (ADR 0246 node I6b) / AIR-915 G5. The offline consumer inventory for the legacy ratings generation pin,
// plus the read-only operator report. This file lives under scripts/ on purpose: the inventory must name consumer
// files literally, and the dormancy text scans over src/ ban several of those path literals in Worker sources —
// keeping the data here leaves every such scan at full strength (no obfuscated filenames in src/). The seams live
// in src/personal-consumer-exits.js and are bundled after AIR-915.
//
// Every consumer of `ratings_domain_authority.generation` in src/ and scripts/, inventoried per consumer (one file
// may pin it several ways). Dispositions: `adopted-g5` — live Worker path uses the I6b seam; `retired-g5` — the
// live bump or leftover pin is gone; `historical-flip` — a G3 cutover package still carries its one-time flip bump
// SQL (already-run offline packages, not a live writer); `ported-i6b` — operator scripts that call operatorReport;
// `i6a` — the claim planner / aggregate exits of AIR-842; `retained-compat` — the consumer still names the marker
// (a stable snapshot after the bump retired, or G2 tooling). `indirect` entries reach the marker through
// `ratingsGate` and never name the table. tests/personal-consumer-exits.mjs proves this list covers the tree per
// file; per-consumer completeness inside an already-listed file is review's job, not the test's.
import {database} from '../src/film-person-authority.js';
import {readStageStatus} from '../src/personal-consumer-exits.js';

export const CONSUMER_INVENTORY=Object.freeze([
 {file:'src/personal-consumer-exits.js',consumer:'letterboxdHandoverFacts (src/worker.js) status evidence (Watchlist + Ratings + control etags)',disposition:'adopted-g5',exit:'readHandoverStatus: C open pins I5b revs; without an open Stage C there is no proof (AIR-1039)'},
 {file:'src/personal-consumer-exits.js',consumer:'letterboxdHandoverGuards combined fence (src/worker.js)',disposition:'adopted-g5',exit:'combinedFenceStatements: ratings d1/open without generation; fact writes do not trip the fence'},
 {file:'src/personal-consumer-exits.js',consumer:'viewIndexD1Version (src/worker.js) token segment r<generation>',disposition:'retired-g5',exit:'after Stage A is open the leftover r segment is omitted; COUNT+SUM(rev) is still not a token (regression in tests/personal-consumer-exits.mjs D)'},
 {file:'src/ratings-d1.js',consumer:'ratingsGate ZIP preview generation source',disposition:'adopted-g5',exit:'after A open letterboxd-archive.js uses capturePreview + checkPreviewToken; ratingsGate generation remains the pre-A pin'},
 {file:'src/admin/letterboxd-archive.js',consumer:'lbaCompare preview re-read drift check',disposition:'adopted-g5',exit:'checkPreviewToken vocabulary maps ratings_domain_generation -> personal_facts_revision / personal_stage_generation; identity, coverage and the other preview fences remain the live preview\'s',indirect:true},
 {file:'src/ratings-d1.js',consumer:'marker read of the Ratings route (the document writers and their fences are removed, AIR-1039)',disposition:'retained-compat',exit:'retires with the Ratings marker'},
 {file:'src/personal-claim-planner.js',consumer:'names the legacy marker only to state the exit (no generation pin is read)',disposition:'i6a',exit:'AIR-842 delivered the planner; nothing to retire here'},
 {file:'src/personal-rating-history.js',consumer:'Film history capture and after-read: the ratings authority row (mode, cutover, generation) is one fence column beside the relational rating rows (AIR-996)',disposition:'retained-compat',exit:'retires when the Diary of the same history no longer depends on ratings_domain_authority; the rating rows themselves never do'},
 {file:'src/personal-facts.js',consumer:'compat bump of the new fact writer',disposition:'retired-g5',exit:'default writes do not bump; explicit compatBump:true remains only for tests of the retired path'},
 {file:'src/personal-control.js',consumer:'compat bump of the Stage C control writers',disposition:'retired-g5',exit:'default control writes do not bump; explicit compatBump:true remains only for tests of the retired path'},
 {file:'scripts/ratings-domain-production.mjs',consumer:'ratings domain operator preflight',disposition:'retained-compat',exit:'retired at G5 with the ratings documents'},
 {file:'scripts/view-index-d1-export.mjs',consumer:'export marker read',disposition:'retained-compat',exit:'same retained pin as the view-index version token; no safe replacement token exists today'},
 {file:'scripts/local-d1.mjs',consumer:'local stand-in marker seeding',disposition:'retained-compat',exit:'dev-only stand-in; retires with the legacy tables'},
 {file:'scripts/footer-memory-profile.mjs',consumer:'generated dev profile marker SQL',disposition:'retained-compat',exit:'dev fixture; retires with the legacy tables'},
 {file:'scripts/air-1031-admin-archive-preview-workerd.mjs',consumer:'synthetic measurement fixture marker seeding (AIR-1031)',disposition:'retained-compat',exit:'offline measurement fixture; retires with the legacy tables'},
 {file:'scripts/discovery-production.mjs',consumer:'production prerequisite table list and marker check',disposition:'retained-compat',exit:'retires at G5 with the legacy tables'},
 {file:'scripts/watchlist-authority-production.mjs',consumer:'OTHER_MARKERS untouched-marker assertion',disposition:'retained-compat',exit:'asserts other domains do not move; the ratings entry retires at G5'},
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
 const bumpRequired=CONSUMER_INVENTORY.some(entry=>entry.disposition==='bump-producer');
 return {stages,compat,exits:{total:CONSUMER_INVENTORY.length,byDisposition,bumpRequired,bumpRetiresWhen:bumpRequired?'a live bump-producer remains':'no live writer bumps the legacy generation'}};
}
