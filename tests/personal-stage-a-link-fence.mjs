// Characterization of a CONFIRMED DEFECT, not a contract: with Personal Stage A open, the Stage A slice fence (ADR 0246 decision 6.2(b))
// refuses every write of `letterboxd/facts/links.json`, and some legacy callers have no relational route around that write.
// The assertions below pin today's broken behaviour; the fix must invert them.
// Real built Worker bundle, scratch SQLite on the active migration chain, synthetic data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {ALL_ACTIVE} from './personal-g1-numbered.mjs';
import {filmSql,claimSql,markerSql} from './personal-facts-support.mjs';

const source=fs.readFileSync(workerBundle().index,'utf8')
 .replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'')
 .replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,'');
const context=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,
 console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa,fetch:()=>{throw new Error('no network');}});
vm.runInContext(source,context);
const Facts=vm.runInContext('LetterboxdFacts',context),Ratings=vm.runInContext('RatingsD1',context);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-a-link-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const chain=ALL_ACTIVE.map(name=>fs.readFileSync('migrations/'+name,'utf8'));
let counter=0;
// `old1` is linked before the flip and has a trusted Film claim; `bare` is linked before the flip and has no Film claim.
// `new1` has a Film claim and no alias yet.
async function world({flipped}){
 const DB=d1Standin(path.join(root,'w'+(counter++)+'.sqlite'));
 for(const text of chain)DB.sql(text);
 DB.sql("UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=1;UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1;"
  +filmSql('film:old')+filmSql('film:new')+claimSql('film:old','letterboxd','old1')+claimSql('film:new','letterboxd','new1'));
 const env={DB,RATINGS_DB_REQUIRED:'on',BUCKET:{get:async()=>null,put:async()=>{throw new Error('unexpected R2 write');}}};
 await Facts.linkFilm(env,{letterboxd:'old1'});
 await Facts.linkFilm(env,{letterboxd:'bare'});
 if(flipped)DB.sql(markerSql('A'));
 return env;
}
const aliases=async env=>Object.keys((await Ratings.readOwned(env,'letterboxd/facts/links.json')).value).sort();
const facts=async env=>(await env.DB.prepare('SELECT film_id,kind FROM personal_fact ORDER BY film_id,kind').all()).results.map(row=>row.film_id+':'+row.kind);
const item=lid=>({lid,watchedDate:'2026-12-20',rating:4,readAt:'2026-12-21T10:00:00.000Z'});
const writers={
 linkFilm:env=>Facts.linkFilm(env,{letterboxd:'new1'}),
 linkLidOnly:env=>Facts.linkLidOnly(env,'new1'),
 linkTmdbOnly:env=>Facts.linkTmdbOnly(env,'555'),
 bridgeDiaryFilm:env=>Facts.bridgeDiaryFilm(env,{lid:'old1',tmdb:'101'}),
 applyDiaryEvidence:env=>Facts.applyDiaryEvidence(env,[item('old1'),item('new1')]),
};

// Control: before the flip every one of these writers succeeds.
for(const [name,write] of Object.entries(writers)){
 const env=await world({flipped:false});
 await assert.doesNotReject(write(env),name+' before the flip');
}

// After the flip a NEW alias is refused by the fence, retried five times and reported as contention. Nothing is stored.
for(const [name,write] of Object.entries(writers)){
 const env=await world({flipped:true});
 await assert.rejects(write(env),{code:'write_contention'},name+' after the flip');
 assert.deepEqual(await aliases(env),['letterboxd:bare','letterboxd:old1'],name+': no alias');
 assert.deepEqual(await facts(env),[],name+': no fact, not even for the already linked film');
}

// An alias that already exists writes no document, so the same page without a new film is applied.
{
 const env=await world({flipped:true});
 await Facts.applyDiaryEvidence(env,[item('old1')]);
 assert.deepEqual(await facts(env),['film:old:rating','film:old:watched']);
 // overlayView drops every personal field after the flip, so an applied film stays "due" and is planned again as a new watch.
 assert.equal((await Facts.planDiaryChanges(env,[item('old1')]))[0]?.kind,'added');
}

// Second blocker on the same path: one linked film without a trusted Film claim aborts the page; later films are not written.
{
 const env=await world({flipped:true});
 await assert.rejects(Facts.applyDiaryEvidence(env,[item('bare'),item('old1')]),{code:'stage_a_film_unresolved'});
 assert.deepEqual(await facts(env),[]);
}

console.log('personal stage A link fence: defect reproduced');
