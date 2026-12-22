import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The generated Worker module binds policyExcludedPresentedFilm from the concatenated script. No test assignment to globalThis.
// An eligible movie admits with an applied admission receipt. A policy-excluded movie writes nothing.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';

assert.equal(typeof globalThis.policyExcludedPresentedFilm,'undefined');
const WB=workerBundle();
const bundle=fs.readFileSync(WB.index,'utf8');
assert.equal(bundle.includes('globalThis.policyExcludedPresentedFilm'),false);
assert.equal(bundle.includes('const presentedFilmPolicy=policyExcludedPresentedFilm'),true);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-admission-bundle-'));
const copy=path.join(root,'worker.mjs');
fs.writeFileSync(copy,bundle+"\nexport const __s7Bundle={admitDiscoveryFilms:CanonicalDiscoveryAdmission.admitDiscoveryFilms,modulePolicy:typeof policyExcludedPresentedFilm==='function',globalPolicy:typeof globalThis.policyExcludedPresentedFilm==='function'};\n");
const quiet=console.log;console.log=()=>{};
const {__s7Bundle:live}=await import(pathToFileURL(copy).href);
console.log=quiet;
assert.equal(typeof globalThis.policyExcludedPresentedFilm,'undefined');
assert.equal(live.modulePolicy,true);
assert.equal(live.globalPolicy,false);

const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const file=path.join(root,'admission.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z' WHERE id=1;");
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const store=(tmdb,title,extra)=>{
 const payload=JSON.stringify({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,...extra});
 sqlite(file,'INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('+[q('tmdb_'+tmdb),q(String(tmdb)),q('movie'),q('tmdb:'+tmdb),'NULL',q('run-1'),'1',q('current'),q(payload)].join(',')+')');
 return payload;
};
store('603','The Matrix',{genres:['Drama'],genreIds:[18]});
store('17','A Documentary',{genres:['Documentary'],genreIds:[99]});
const entry=(tmdb,title,extra)=>({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,...extra});
const soon=()=>new Date(Date.now()+120000).toISOString();
const out=await live.admitDiscoveryFilms({DB:d1Standin(file,{exprDepth:100})},{films:{tmdb_603:entry('603','The Matrix',{genres:['Drama'],genreIds:[18]}),tmdb_17:entry('17','A Documentary',{genres:['Documentary'],genreIds:[99]})},written:['tmdb_603','tmdb_17'],now:soon,sweepLimit:0,localizationLimit:0});
assert.equal(out.applied,1,JSON.stringify(out));
assert.equal(out.refused,1,JSON.stringify(out));
assert.equal(out.failed,0,JSON.stringify(out));
const films=rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
assert.deepEqual(films,['film:tmdb:603']);
const receipts=rows(file,"SELECT operation,state,target_id FROM canonical_write_receipt ORDER BY operation,target_id");
assert.deepEqual(receipts,[{operation:'film_admission',state:'applied',target_id:'film:tmdb:603'}]);
assert.equal(typeof globalThis.policyExcludedPresentedFilm,'undefined');
console.log('discovery-admission-bundle: ok');
