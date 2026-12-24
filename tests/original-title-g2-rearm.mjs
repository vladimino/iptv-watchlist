// AIR-1101: the original-title re-arm operator, on the real migrated schema, inbox, drain and producer. Injected responses and synthetic ids only; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,movie,upstream,lbPage} from './catalog-enrichment-fixtures.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as D from '../src/catalog-enrichment-drain.js';
import * as Op from '../scripts/original-title-g2-rearm-production.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-title-g2-rearm-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:tmdb:603';
let n=0;
const copy=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return file;};

// ---- the Catalog Enrichment producer world (AIR-605 harness, reduced) ----
async function world({lid='abc',tmdb='603'}={}){
 const file=copy();
 sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');`+(tmdb?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${tmdb}',1,0,NULL);`:'')+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${tmdb}','rated','',1,'pending','${T}');`);
 const env={DB:d1Standin(file)};
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 const [signal]=await S.runnableSignals(env,{now:at(1)});
 assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);
 return {file,env,generation,leaseId:lease.leaseId};
}

const AT=at(100);
const argv=(...args)=>['node','op','--target','iptv',...args];
const applyArgs=['--apply','--confirm','apply','--at',AT,'--operator-sha256',Op.operatorSha256(),'--limit','10'];
const run=(w,args)=>Op.runRearmProduction({argv:argv(...args),deps:{binding:d1Standin(w.file)}});
const stateOf=w=>JSON.stringify(['enrichment_signal','catalog_enrichment_state','film','film_dimension'].map(table=>rows(w.file,'SELECT * FROM '+table+' ORDER BY 1,2,3')));
let tick=0;
const drain=(w,fetchImpl,now)=>D.drain(w.env,{runId:'run-title-'+(tick++)+'-abcdef',clock:()=>now,tools,fetchImpl});
const calls=(impl,part)=>impl.calls.filter(url=>url.includes(part)).length;
const otherRows=w=>rows(w.file,"SELECT part,source,slot,status,refresh_epoch,updated_at FROM catalog_enrichment_state WHERE part IN ('credits','localization') OR (part='core' AND source<>'tmdb') ORDER BY 1,2,3");
const title=w=>rows(w.file,`SELECT original_title AS t FROM film WHERE id='${FILM}'`)[0].t;
const carrier=w=>JSON.parse(rows(w.file,`SELECT provenance_json AS p FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity'`)[0]?.p||'null')?.titleSource??null;
const tm=movie({original_title:'The Matrix'});

// a Film settled BEFORE AIR-933: the Russian distribution title stored as original, no attestation
async function settled(){
 const w=await world();
 await S.releaseLease(w.env,{leaseId:w.leaseId,now:at(2)});
 await drain(w,upstream({tm}),at(10));
 sqlite(w.file,`UPDATE film SET original_title='Матрица' WHERE id='${FILM}';DELETE FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity';UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.coverage.originalTitle') WHERE part='core';`);
 const st=rows(w.file,"SELECT part,source,status,reason,retry_at FROM catalog_enrichment_state");assert.ok(st.find(r=>r.part==='core'&&r.source==='tmdb').status.startsWith('complete'),JSON.stringify(st));
 return w;
}

// ---- arguments ----
for(const bad of [['--apply'],['--dry-run','--apply'],applyArgs.slice(0,-2),[...applyArgs.slice(0,-1),'8001'],['--withdraw','--confirm','apply']])assert.throws(()=>Op.parseArgs(argv(...bad)),error=>error.exit===2,JSON.stringify(bad));

// ---- include predicate and typed exclusions ----
{
 const anchor={film_id:'film:a',scheme:'tmdb',value:'603',trusted:1,conflicting:0,other_owner:0,retired:0};
 const facts=over=>({film_id:'film:a',original_title:'Матрица',provenance_json:null,core_json:null,held:0,scoped:1,...over});
 const source=(name,extra={})=>({provenance_json:JSON.stringify({titleSource:{source:name,...extra}})});
 const reason=(over,anchors=[anchor],universal=true)=>Op.classify(facts(over),anchors,{universal}).reason??null;
 assert.equal(reason({}),null);
 assert.equal(reason(source('tmdb')),null,'legacy rank-only tmdb');
 assert.equal(reason(source('letterboxd')),null);
 assert.equal(reason(source('tmdb',{field:'original_title',value:'Матрица',anchor:{scheme:'tmdb',value:'603'}})),'already_attested');
 assert.equal(reason(source('tmdb',{field:'original_title',value:'Матрица',anchor:{scheme:'tmdb',value:'1'}})),null,'bound to another anchor');
 assert.equal(reason(source('dictionary')),'higher_ranked_carrier');
 assert.equal(reason({identity_authority:'owner'}),'owner_kept');
 assert.equal(reason({identity_status:'reviewed'}),'reviewed_kept');
 assert.equal(reason({},[]),'no_tmdb_anchor');
 assert.equal(reason({},[{...anchor,retired:1}]),'no_tmdb_anchor');
 assert.equal(reason({redirected:1}),'core_tmdb_inapplicable');
 assert.equal(reason({core_json:JSON.stringify({coverage:{originalTitle:{outcome:'missing'}}})}),'tmdb_has_no_original');
 assert.equal(reason({signal_state:'pending',signal_digest:'x'}),'signal_pending');
 assert.equal(reason({metadata_locked:1}),'metadata_locked');
 assert.equal(reason({held:1}),'held');
 assert.equal(reason({scoped:0},[anchor],false),'no_enabled_scope');
}

// ---- dry run writes nothing; apply arms once; the real drain reads TMDB core only and attests; a rerun selects nothing ----
{
 const w=await settled();
 const before=stateOf(w),others=otherRows(w);
 const dry=await run(w,['--dry-run']);
 assert.equal(dry.exit,0,JSON.stringify(dry.result));
 assert.deepEqual([dry.result.totals.eligible,dry.result.totals.cyrillic,dry.result.totals.armed],[1,1,0],JSON.stringify(dry.result));
 assert.equal(stateOf(w),before,'dry run writes nothing');
 assert.equal((await run(w,applyArgs.map(v=>v===Op.operatorSha256()?'a'.repeat(64):v))).result.reason,'operator_sha256_mismatch');
 const applied=await run(w,applyArgs);
 assert.deepEqual([applied.exit,applied.result.totals.armed],[0,1],JSON.stringify(applied.result));
 assert.deepEqual(rows(w.file,"SELECT kind,source,part,state,cause_ref FROM enrichment_signal WHERE subject='"+FILM+"'"),[{kind:'source_changed',source:'tmdb',part:'core',state:'pending',cause_ref:Op.CAUSE}]);
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1);
 const probe=upstream({tm});
 await drain(w,probe,at(200));
 assert.equal(calls(probe,'themoviedb'),1,JSON.stringify(probe.calls));
 assert.equal(calls(probe,'letterboxd')+calls(probe,'boxd.it')+calls(probe,'wikidata'),0,JSON.stringify(probe.calls));
 assert.equal(title(w),'The Matrix');
 assert.equal(carrier(w).value,'The Matrix');
 assert.deepEqual(otherRows(w),others,'credits, localization and the other core source are not reopened');
 const after=await run(w,applyArgs);
 assert.deepEqual([after.result.totals.armed,after.result.skipped.already_attested,after.result.outstandingBefore],[0,1,0],JSON.stringify(after.result));
}

// ---- withdraw closes the unconsumed signal and allows arming again ----
{
 const w=await settled();
 await run(w,applyArgs);
 const back=await run(w,['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()]);
 assert.deepEqual([back.exit,back.result.withdrawn,back.result.outstanding],[0,1,0],JSON.stringify(back.result));
 const probe=upstream({tm});
 await drain(w,probe,at(200));
 assert.equal(calls(probe,'themoviedb'),0);
 assert.equal((await run(w,applyArgs)).result.totals.armed,1);
}

// ---- a failed write never moves the resume cursor past the unarmed Film ----
{
 const w=await settled();
 const db=d1Standin(w.file);
 const out=await Op.rearm({db,writeDb:{prepare:q=>db.prepare(q),batch:async()=>{throw new Error('lost');}},apply:true,at:AT});
 assert.deepEqual([out.totals.armed,out.stopped?.filmId,out.next],[0,FILM,''],JSON.stringify(out));
}

console.log('original-title G2 re-arm operator checks passed');
