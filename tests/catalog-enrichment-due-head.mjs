// AIR-814: the due-head livelock. A verified empty credits set must settle the due row, and a closed
// Letterboxd agreement gate must not leave credits immediately runnable. Real migrated schema, injected
// fetches, synthetic ids only. Selection order and the catch-up cursor are out of scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as D from '../src/catalog-enrichment-drain.js';
import {res,tools,lbPage,movie,upstream} from './catalog-enrichment-fixtures.mjs';
import {migratedCopy} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-due-head-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const FILM='film:tmdb:603';
let n=0;
async function world({lid=null,tmdb='603'}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');`+(tmdb?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${tmdb}',1,0,NULL);`:'')+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+"DELETE FROM enrichment_signal;").status,0);
 const env={DB:d1Standin(file)};
 assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${tmdb||'0'}','rated','',1,'pending','${T}');`).status,0);
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 if(tmdb){const [signal]=await S.runnableSignals(env,{now:at(1),universal:true});assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1),universal:true})).consumed,true);}
 // ADR 0269 amendment 2026-12-24: a movie with a TMDB id takes Letterboxd credits only where Letterboxd already holds them; a Letterboxd world here stands for that
 if(lid&&tmdb)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'due','name_link_pending','${T}','${T}')`).status,0);
 return {file,env,generation,leaseId:lease.leaseId};
}
const step=(w,fetchImpl,now=at(10),over={})=>PR.processFilm(w.env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env:w.env,...over});
const creditsRow=(file,source='tmdb')=>PR.rowView(rows(file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='credits' AND source='${source}' AND slot=0`)[0]);
const filmJson=file=>JSON.parse(rows(file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='film'`)[0].j||'null');
const immediatelyDue=(file,now)=>rows(file,`SELECT part,source,status,retry_at,pending_since FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='credits' AND status IN ('due','deferred_repair') AND (retry_at IS NULL OR retry_at<='${now}')`);
const dueHead=async(w,now)=>{
 assert.equal(rows(w.file,'SELECT universal_enabled AS u FROM catalog_enrichment_control WHERE id=1')[0].u,1,'due-head checks use the universal selection path');
 const due=await D.dueFilms(w.env,{now,universal:true});
 return [...due.addressed,...due.live,...due.background].map(item=>item.filmId);
};
const assertOnHead=async(w,now,why)=>{
 assert.ok((await dueHead(w,now)).includes(FILM),why||'the Film is on the universal due head');
};
const assertOffHead=async(w,now,why)=>{
 assert.ok(!(await dueHead(w,now)).includes(FILM),why||'the Film leaves the universal due head');
};
const emptyTmdb=movie({credits:{cast:[],crew:[]}});
const settleOthers=file=>sqlite(file,`UPDATE catalog_enrichment_state SET status='complete',retry_at=NULL,pending_since=NULL WHERE film_id='${FILM}' AND part<>'film' AND part<>'credits'`);

// ---- verified empty TMDB credits settle the due row ----
{
 const w=await world();
 await step(w,upstream({tm:emptyTmdb}));
 await assertOnHead(w,at(11),'empty TMDB credits are selected by universal dueFilms before they settle');
 const result=await step(w,upstream({tm:emptyTmdb}),at(11));
 assert.equal(result.state,'done');
 const row=creditsRow(w.file);
 assert.ok(['complete','complete_with_gaps'].includes(row.status),'a verified empty expected set settles the due credits row: '+JSON.stringify(row));
 assert.equal(row.retryAt,null);
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='${FILM}'`)[0].n,0);
 assert.deepEqual(immediatelyDue(w.file,at(12)),[],'the settled empty set is not immediately due');
 await assertOffHead(w,at(12),'the Film leaves the due head after the empty set is settled');
 const idle=await step(w,upstream({tm:emptyTmdb}),at(12));
 assert.equal(idle.state,'idle','a settled empty set is not fetched again');
}

// ---- unknown, failed or unverified credits do not settle ----
{
 const missing=await world();
 await step(missing,upstream({}));
 await step(missing,upstream({tm:movie({credits:undefined})}),at(11));
 const unread=creditsRow(missing.file);
 assert.equal(unread.status,'due','an unreadable credits section is not a verified empty set');
 assert.equal(unread.reason,'unreadable_credits');
 assert.ok(unread.retryAt>at(11));

 const transport=await world();
 await step(transport,upstream({}));
 await step(transport,upstream({tm:'transport'}),at(11));
 const moved=creditsRow(transport.file);
 assert.equal(moved.status,'due','a transport failure does not settle credits');
 assert.ok(moved.retryAt>at(11));
 assert.ok(moved.pendingSince);

 const failed=await world();
 await step(failed,upstream({}));
 await step(failed,upstream({tm:res(404)}),at(11));
 assert.equal(creditsRow(failed.file).status,'due','a failed TMDB answer does not settle credits');
}

// ---- name-only Letterboxd credits with no writable person settle as complete_with_gaps ----
{
 const w=await world({lid:'abc'});
 const page=lbPage({actors:[{name:'Nameless'}]}).replace('"director":[{"name":"Lana","url":"/director/lana/"}]','"director":[]');
 await step(w,upstream({lb:page}));
 await step(w,upstream({lb:page}),at(11));
 const row=creditsRow(w.file,'letterboxd');
 assert.equal(row.status,'complete_with_gaps','name-only credits with an empty writable set settle with gaps: '+JSON.stringify(row));
 assert.ok((row.gaps||[]).some(item=>item==='name_only_credit'||item?.gap==='name_only_credit'));
}

const closeAgreement=(file,digest)=>{
 sqlite(file,`UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.agreedAnchorDigest') WHERE film_id='${FILM}' AND part='film'`);
 sqlite(file,`UPDATE catalog_enrichment_state SET status='due',retry_at=NULL,pending_since=NULL WHERE film_id='${FILM}' AND part='credits' AND source='letterboxd'`);
 settleOthers(file);
 assert.equal(filmJson(file).agreedAnchorDigest??null,null);
 assert.equal(filmJson(file).anchorDigest,digest);
 const stuck=creditsRow(file,'letterboxd');
 assert.equal(stuck.status,'due');
 assert.equal(stuck.retryAt,null);
 assert.ok(stuck.expected&&Array.isArray(stuck.expected.items)&&stuck.expected.total>=1,'the published Letterboxd plan is still present');
};

// ---- closed Letterboxd agreement gate: a 404 keeps the gate closed and must leave the due head ----
{
 const w=await world({lid:'abc'});
 await step(w,upstream({}));
 await step(w,upstream({}),at(11));
 assert.equal(creditsRow(w.file,'letterboxd').status,'complete');
 closeAgreement(w.file,filmJson(w.file).anchorDigest);
 await assertOnHead(w,at(20),'closed-gate credits are selected by universal dueFilms before the step');
 const up=upstream({lb:'404'});
 const result=await step(w,up,at(20));
 assert.equal(result.state,'done');
 assert.equal(filmJson(w.file).agreedAnchorDigest??null,null,'a Letterboxd 404 must not record agreement');
 const after=creditsRow(w.file,'letterboxd');
 assert.equal(after.status,'due');
 assert.equal(immediatelyDue(w.file,at(20)).length,0,'a closed agreement gate must not leave credits immediately runnable: '+JSON.stringify({after,fetched:up.calls,film:filmJson(w.file)}));
 await assertOffHead(w,at(20),'the Film leaves the due head while the agreement gate stays closed');
 const core=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='letterboxd'`)[0]);
 assert.ok(after.retryAt>at(20)||core.retryAt>at(20),'without agreement the Film waits on an existing retry, not a new timeout');
 assert.equal(core.pendingSince,null,'the 72 h fallback is not started without a Letterboxd transport outcome');
}

// ---- closed gate with an existing Letterboxd backoff: resume must not fetch and must park credits ----
{
 const w=await world({lid:'abc'});
 await step(w,upstream({}));
 await step(w,upstream({}),at(11));
 closeAgreement(w.file,filmJson(w.file).anchorDigest);
 sqlite(w.file,`UPDATE catalog_enrichment_state SET retry_at='${at(100)}' WHERE film_id='${FILM}' AND source='letterboxd' AND part<>'film'`);
 sqlite(w.file,`UPDATE catalog_enrichment_state SET retry_at=NULL WHERE film_id='${FILM}' AND part='credits' AND source='letterboxd'`);
 await assertOnHead(w,at(20),'backed-off Letterboxd rows must not hide immediately due credits from the due head');
 const up=upstream({});
 const result=await step(w,up,at(20));
 assert.equal(result.state,'done');
 assert.equal(filmJson(w.file).agreedAnchorDigest??null,null,'an existing Letterboxd backoff must keep the agreement gate closed');
 assert.equal(up.calls.some(url=>String(url).includes('letterboxd')||String(url).includes('boxd.it')),false,'backoff skips the Letterboxd fetch');
 const after=creditsRow(w.file,'letterboxd');
 assert.equal(after.status,'due');
 assert.equal(after.retryAt,at(100),'credits park on the existing Letterboxd retry, not a new timeout');
 assert.equal(immediatelyDue(w.file,at(20)).length,0);
 await assertOffHead(w,at(20));
}

// ---- closed gate + Letterboxd transport starts the existing fallback clock, and does not start it early ----
{
 const w=await world({lid:'abc'});
 await step(w,upstream({}));
 await step(w,upstream({}),at(11));
 closeAgreement(w.file,filmJson(w.file).anchorDigest);
 sqlite(w.file,`UPDATE catalog_enrichment_state SET status='due',retry_at=NULL,pending_since=NULL,failures=0,transport_streak=0 WHERE film_id='${FILM}' AND part='core' AND source='letterboxd'`);
 await assertOnHead(w,at(20));
 const up=upstream({lb:'transport'});
 await step(w,up,at(20));
 assert.equal(filmJson(w.file).agreedAnchorDigest??null,null,'Letterboxd transport must not record agreement');
 const core=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='letterboxd'`)[0]);
 assert.equal(core.pendingSince,at(20),'pending_since starts only from the Letterboxd transport outcome');
 assert.ok(core.retryAt>at(20));
 assert.equal(immediatelyDue(w.file,at(20)).length,0,'transport backoff takes the credits row off the immediate due head');
 await assertOffHead(w,at(20));
}

// ---- after 72 h a Letterboxd credit namespace stays gated; backoff must still park immediately due credits ----
{
 const w=await world({lid:'abc'});
 await step(w,upstream({}));
 await step(w,upstream({}),at(11));
 closeAgreement(w.file,filmJson(w.file).anchorDigest);
 sqlite(w.file,`UPDATE catalog_enrichment_state SET pending_since='${at(20-73*3600)}',retry_at='${at(100)}' WHERE film_id='${FILM}' AND source='letterboxd' AND part<>'film'`);
 sqlite(w.file,`UPDATE catalog_enrichment_state SET status='due',retry_at=NULL WHERE film_id='${FILM}' AND part='credits' AND source='letterboxd'`);
 await assertOnHead(w,at(21),'after 72 h immediately due Letterboxd credits are still selected while the gate is closed');
 const late=upstream({});
 const result=await step(w,late,at(21));
 assert.equal(result.state,'done');
 assert.equal(filmJson(w.file).agreedAnchorDigest??null,null,'the 72 h fallback must not open a Letterboxd credit namespace');
 assert.equal(late.calls.some(url=>String(url).includes('letterboxd')||String(url).includes('boxd.it')),false);
 const credits=creditsRow(w.file,'letterboxd');
 assert.equal(credits.status,'due');
 assert.equal(credits.retryAt,at(100),'after 72 h a closed Letterboxd gate still parks credits on the existing retry');
 assert.equal(immediatelyDue(w.file,at(21)).length,0,'after 72 h a closed gate must not return done with credits immediately due');
 await assertOffHead(w,at(21));
 const core=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='letterboxd'`)[0]);
 assert.equal(core.pendingSince,at(20-73*3600),'the existing fallback clock is not restarted');
}
