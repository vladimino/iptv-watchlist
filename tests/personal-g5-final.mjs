// AIR-915 / ADR 0246 G5 final. Offline: after Stages A/B/C G5 and I6b, live writers stop the shared
// ratings_domain_authority.generation bump; handover pins I5b revs after C open; ZIP uses checkPreviewToken
// after A open; the view-index token drops leftover r after A open. Physical DROP/DELETE is out of scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {world,obs,clock,generation} from './personal-facts-support.mjs';
import {writeObservation} from '../src/personal-facts.js';
import {mergePersonalRows} from '../src/personal-reassignment.js';

const KEY='lb-x';
const tick=clock();
const write=(env,filmId,kind,observation,extra={})=>writeObservation(env,{filmId,kind,observation,sourceKey:'letterboxd:x',now:tick,...extra});
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);

{
 const a=fs.readFileSync('src/personal-stage-a-route.js','utf8');
 const b=fs.readFileSync('src/personal-stage-b-route.js','utf8');
 const c=fs.readFileSync('src/personal-stage-c-route.js','utf8');
 const facts=fs.readFileSync('src/personal-facts.js','utf8');
 const reassignment=fs.readFileSync('src/personal-reassignment.js','utf8');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const archive=fs.readFileSync('src/admin/letterboxd-archive.js','utf8');
 const ratings=fs.readFileSync('src/ratings-d1.js','utf8');
 assert.equal(a.includes('compatBump:true'),false,'Stage A route does not opt into the retired bump');
 assert.equal(b.includes('COMPAT_BUMP'),false,'Stage B route does not bump');
 assert.equal(c.includes('COMPAT_BUMP'),false,'Stage C route does not bump');
 assert.equal(reassignment.includes('ratings_domain_authority'),false,'merge/split no longer bump');
 assert.match(facts,/compatBump=false/);
 assert.match(worker,/if\(marker\?\.authority==='d1'\)return token/);
 assert.match(archive,/PersonalConsumerExits\.capturePreview/);
 assert.match(archive,/PersonalConsumerExits\.checkPreviewToken/);
 assert.equal(/DROP TABLE ratings_/.test(ratings+a+b+c+worker),false,'no physical DROP here');
 assert.equal(/DELETE FROM ratings_document WHERE key IN/.test(ratings+a+b+c+worker),false,'no bulk Personal-key DELETE here');
 assert.ok(fs.readFileSync('src/personal-baseline-stage-a-cutover.js','utf8').includes("UPDATE ratings_domain_authority SET generation=generation+1"),'G3 A flip SQL stays');
 assert.ok(fs.readFileSync('src/personal-diary-cutover.js','utf8').includes("UPDATE ratings_domain_authority SET generation=generation+1"),'G3 B flip SQL stays');
 assert.ok(fs.readFileSync('src/personal-control-cutover.js','utf8').includes("UPDATE ratings_domain_authority SET generation=generation+1"),'G3 C flip SQL stays');
}

{
 const w=world();
 await write(w.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'g5'}));
 assert.equal(generation(w.file),0);
 const merged=await mergePersonalRows(w.env,{reassignmentId:'g5-merge',fromFilmId:'film:a',toFilmId:'film:b',now:tick});
 assert.equal(merged.outcome,'merged');
 assert.equal(generation(w.file),0);
}

console.log('personal-g5-final: live bump retired; I6b handover/ZIP/view-index adopted; G3 flip SQL kept; no DROP');
