import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-958 / ADR 0241 decision 10: retirement of the Ratings-specific bridge as a permanent prerequisite of a live lid claim.
// Code search: unified LID-first identity settles without bridgeDiaryFilm success; Discovery TMDB-first never names a lid.
// KEEP: ADR 0184 Ratings proof, claim_pending of already-linked pairs, inferred-import receipts, Personal factKey intake.
// Real schema: LID-first unified admission writes both claims with no Ratings documents. No Worker, Watchlist edit, flag or production write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {admitUnified} from '../src/film-admission-unified.js';
import {catalogFilmIdentityBridge} from '../src/canonical-catalog-reader.js';

const strip=text=>text.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'');
const identity=fs.readFileSync('src/letterboxd-diary-identity.js','utf8');
const identityCode=strip(identity);
assert.ok(identityCode.includes('settleUnifiedLidClaim'),'unified LID-first identity has a Ratings-independent settlement');
assert.equal((identity.match(/await settleUnifiedLidClaim\(item,tmdb,src\)/g)||[]).length,2,'Diary and Watchlist unified paths share the settlement');
const diary=identity.slice(identity.indexOf('const resolveAtD1Unified'),identity.indexOf('const resolveAtD1Watchlist'));
const watch=identity.slice(identity.indexOf('const resolveAtD1Watchlist'),identity.indexOf('const resolveAtD1='));
for(const [name,block] of [['Diary',diary],['Watchlist',watch]]){
 assert.ok(!block.includes('link_failed'),name+' unified path must not fail identity on a Ratings miss');
 assert.ok(!block.includes('link_conflict'),name+' unified path must not fail identity on a Ratings conflict');
 assert.ok(!block.includes('handoff('),name+' unified path must not hand off a live lid claim to ADR 0184');
}
assert.ok(identity.includes("record(item,linked.state==='conflict'?'link_conflict':'link_failed'"),'legacy writer still gates on the Ratings link (KEEP historical repair)');
assert.ok(identity.includes("prior.reason===CLAIM_REASON&&claimDue(prior)&&String(prior.tmdb)===String(own.tmdb))claimPairs.push"),'claim_pending of an already-linked pair is still served (KEEP historical repair)');
assert.ok(identity.includes("if(!own.factKey&&route!=='watchlist_admission'){counts.skipped++;"),'Diary still skips intake without a Personal record; Watchlist LID-first does not (AIR-905 G5)');

const discovery=strip(fs.readFileSync('src/discovery-unified-admission.js','utf8'));
assert.match(discovery,/admitUnified\(env,\{tmdb:built\.proof\.tmdb/);
assert.ok(!/\blid:/.test(discovery),'Discovery TMDB-first admission never names a lid');
assert.ok(!/ensureLetterboxdClaims/.test(discovery),'Discovery does not offer a lid claim');

const claim=fs.readFileSync('src/canonical-letterboxd-claim.js','utf8');
assert.ok(claim.includes('async function linkEvidence'),'ADR 0184 still requires the Ratings link as historical repair proof');
assert.ok(claim.includes("reason:'ratings_link_absent'"));
assert.ok(claim.includes('LETTERBOXD_CLAIM_SOURCE'));

const facts=fs.readFileSync('src/letterboxd-facts.js','utf8');
assert.ok(facts.includes('admitInferredFilm, admitInferredAtD1, the pre-canonical link) are retired'),'AIR-910 inferred trusted-claim and pre-canonical link stay retired');
assert.ok(facts.includes('Historical receipts stay readable'),'historical inferred R2 receipts stay readable');
assert.ok(facts.includes('ensureChunkClaims'),'baseline import still offers verified pairs after the chunk receipt (KEEP repair)');
assert.ok(facts.includes("item.identity!=='inferred'"),'inferred import items are still never offered a trusted claim');
assert.ok(!/function admitInferredFilm/.test(strip(facts)),'admitInferredFilm is not a live writer');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s11c-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const STAMP='2026-12-20T21:00:00.000Z';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
 +"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+STAMP+"');"
 +"INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+STAMP+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
let n=0;
function open(){
 const file=path.join(root,'r-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,OPEN).status,0);
 assert.equal(sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'").status,0);
 return file;
}
const sha=c=>c.repeat(64);
const evidence=()=>planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'Ab1'},relation:'same_work',object:{kind:'tmdb_movie',value:'603'},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:sha('e'),sourceRef:'check:Ab1',observedAt:STAMP});
{
 const file=open(),env={DB:d1Standin(file,{exprDepth:100})};
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM ratings_document")[0].n,0,'no Ratings documents');
 const out=await admitUnified(env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999},evidence:await evidence(),now:()=>new Date().toISOString()});
 assert.deepEqual([out.outcome,out.id,out.added],['admitted','film:tmdb:603',['tmdb','letterboxd']],JSON.stringify(out));
 assert.deepEqual(rows(file,'SELECT scheme,value,trusted FROM film_external_id ORDER BY scheme'),[{scheme:'letterboxd',value:'Ab1',trusted:1},{scheme:'tmdb',value:'603',trusted:1}]);
 const bridge=await catalogFilmIdentityBridge(env,'Ab1');
 assert.equal(bridge.state,'ok',JSON.stringify(bridge));
 assert.equal(bridge.lid,'Ab1');
 assert.equal(bridge.tmdb,'603');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM ratings_document")[0].n,0,'admission wrote no Ratings document');
}

console.log('ratings-link-lid-claim-retirement: ok');
