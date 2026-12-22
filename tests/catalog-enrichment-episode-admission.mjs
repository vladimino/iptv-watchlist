import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-739: dormant episode admission operator. Offline sqlite only. Nothing here is a production GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {migratedEpisode,migratedEpisodeD1} from './catalog-enrichment-episode-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as A from '../src/catalog-enrichment-episode-admission.js';
import * as Op from '../scripts/catalog-enrichment-episode-admission-production.mjs';

const NOW='2026-12-06T15:00:00.000Z';
const GO='https://trello.com/c/xx13311j#comment-owner-go';
const SHA=Op.operatorSha256();
const run=file=>({DB:d1Standin(file)});
const Aargv=(...a)=>['node','x',...a];

{
 const file=migratedEpisodeD1();const env=run(file);
 const pre=await A.episodeAdmissionPreflight(env,{now:NOW});
 assert.equal(pre.ok,true);
 assert.equal(pre.facts.episodeSchema,'active');
 assert.equal(pre.facts.eventsRoute,'d1');
 assert.equal(pre.facts.openLowerGen,null);
 const out=await A.admitEpisode(env,{now:NOW,by:'operator:AIR-739',goReference:GO});
 assert.deepEqual([out.opened,out.already,out.lowerGen],[true,false,1]);
 const again=await A.admitEpisode(env,{now:NOW,by:'operator:AIR-739',goReference:GO});
 assert.equal(again.already,true);
 assert.equal(again.lowerGen,1);
}

{
 const env=run(migratedEpisode());
 const pre=await A.episodeAdmissionPreflight(env,{now:NOW});
 assert.equal(pre.ok,false);
 assert.ok(pre.problems.includes('authority_not_d1'));
 const out=await A.admitEpisode(env,{now:NOW,by:'operator:AIR-739',goReference:GO});
 assert.equal(out.opened,false);
}

{
 const env=run(migrated(67));
 const pre=await A.episodeAdmissionPreflight(env,{now:NOW});
 assert.equal(pre.ok,false);
 assert.ok(pre.problems.includes('schema_not_applied'));
}

{
 assert.deepEqual(Op.parseArgs(Aargv()).report,{configured:false,writes:false,writeState:'none'});
 assert.throws(()=>Op.parseArgs(Aargv('--admit')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(Aargv('--status','--target','other')),e=>e.reason==='target_invalid');
 const full=['--admit','--target','iptv','--by','operator:AIR-739','--go',GO,'--confirm','admit','--operator-sha256',SHA];
 assert.deepEqual(Op.parseArgs(Aargv(...full)),{command:'admit',params:{by:'operator:AIR-739',go:GO,operatorSha256:SHA}});
 assert.throws(()=>Op.parseArgs(Aargv(...full.map(x=>x==='admit'?'activate':x))),e=>e.reason==='confirm');
 assert.throws(()=>Op.parseArgs(Aargv('--status','--admit','--target','iptv')),e=>e.reason==='usage');
 const r=spawnSync(process.execPath,['scripts/catalog-enrichment-episode-admission-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0);
 assert.deepEqual(JSON.parse(r.stdout),{configured:false,writes:false,writeState:'none'});
}

{
 const files=Op.fileDigests();
 assert.deepEqual(files.map(f=>f.file),['scripts/catalog-enrichment-episode-admission-production.mjs','src/catalog-enrichment-episode-admission.js','src/catalog-enrichment-episode-d1.js']);
 assert.match(SHA,/^[0-9a-f]{64}$/);
}

{
 const env=run(migratedEpisodeD1());
 const status=await Op.runCatalogEnrichmentEpisodeAdmissionProduction({argv:Aargv('--status','--target','iptv'),now:()=>Date.parse(NOW),deps:{binding:env}});
 assert.equal(status.exit,0);
 assert.equal(status.result.decision,'ready');
 assert.equal(status.result.writes,false);
 const admit=await Op.runCatalogEnrichmentEpisodeAdmissionProduction({argv:Aargv('--admit','--target','iptv','--by','operator:AIR-739','--go',GO,'--confirm','admit','--operator-sha256',SHA),now:()=>Date.parse(NOW),deps:{binding:env}});
 assert.equal(admit.exit,0);
 assert.equal(admit.result.opened,true);
 assert.equal(admit.result.writes,true);
 const noop=await Op.runCatalogEnrichmentEpisodeAdmissionProduction({argv:Aargv('--admit','--target','iptv','--by','operator:AIR-739','--go',GO,'--confirm','admit','--operator-sha256',SHA),now:()=>Date.parse(NOW),deps:{binding:env}});
 assert.equal(noop.exit,0);
 assert.equal(noop.result.already,true);
 assert.equal(noop.result.writes,false);
}

{
 const importers=[];
 for(const name of fs.readdirSync('src'))if(name.endsWith('.js')&&name!=='catalog-enrichment-episode-admission.js'&&fs.readFileSync('src/'+name,'utf8').includes('catalog-enrichment-episode-admission'))importers.push(name);
 assert.deepEqual(importers,[],'the admission operator is not imported by the Worker');
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/catalog-enrichment-episode-admission/);
}

console.log('catalog-enrichment-episode-admission: ok');
