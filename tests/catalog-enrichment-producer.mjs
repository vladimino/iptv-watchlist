// AIR-605: the producer step (src/catalog-enrichment-producer.js; ADR 0211 as amended by ADR 0219) end to end on the real migrated schema: from an `admitted` signal to the receipted core, localization and credits units and
// the state rows, with injected fetches. Synthetic ids and pages only; no network, nothing applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as D from '../src/catalog-enrichment-discovery.js';
import {Plan} from '../src/catalog-enrichment-plan.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-producer-'));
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
async function world({lid='abc',tmdb='603',control=true,scope='rated'}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');`+(tmdb?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${tmdb}',1,0,NULL);`:'')+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+"DELETE FROM enrichment_signal;").status,0);
 const env={DB:d1Standin(file)};
 let generation=0;
 if(control){
  assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('${scope}',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${tmdb||'0'}','${scope==='discovery'?'discovery':'rated'}','',1,'pending','${T}');`).status,0);
  generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 }
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 if(control&&tmdb){const [signal]=await S.runnableSignals(env,{now:at(1)});assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);}
 return {file,env,generation,leaseId:lease.leaseId};
}
// ---- injected pages and responses (shared fixtures) ----
import {res,attr,extractYear,parseFilm,tools,lbPage,movie,upstream} from './catalog-enrichment-fixtures.mjs';
import {migratedCopy} from './schema-template.mjs';
const step=(w,fetchImpl,now=at(10),over={})=>PR.processFilm(w.env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env:w.env,...over});
const states=file=>Object.fromEntries(rows(file,'SELECT part||\':\'||source||\':\'||slot AS k,status FROM catalog_enrichment_state').map(r=>[r.k,r.status]));
const meta=file=>rows(file,`SELECT year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id='${FILM}'`)[0]||null;
const credits=file=>rows(file,`SELECT person_id,role,ordinal FROM film_person_credit WHERE film_id='${FILM}' ORDER BY role,ordinal`);
const loc=file=>rows(file,`SELECT source,value FROM film_localization_source WHERE film_id='${FILM}' ORDER BY source`);
const filmJson=file=>JSON.parse(rows(file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='film'`)[0].j||'null');

// ---- the whole path: first the anchor check opens the plan, then one fetch round writes everything ----
{
 const w=await world();
 const up=upstream({});
 const first=await step(w,up);
 assert.equal(first.state,'replan','a new Film is first anchor-checked: the plan epoch is raised and the work replanned');
 assert.equal(up.calls.length,0,'no request before the anchors are checked');
 const second=await step(w,up,at(11));
 assert.equal(second.state,'done');
 assert.equal(up.calls.length,4,'boxd.it + the film page, TMDB, Wikidata: at most four requests for the acquisition');
 assert.deepEqual(meta(w.file),{year:1999,runtime:136,synopsis:'tm synopsis',poster:'https://image.tmdb.org/t/p/w500/ru.jpg',url:'https://letterboxd.com/film/the-matrix/',genres_json:'["Sci-Fi"]'},'Letterboxd fills every blank core field first (the fixed provider order), EXCEPT the synopsis and the poster: a verified Russian TMDB value outranks the assumed-English synopsis and the unlabelled poster of Letterboxd on a blank field (ADR 0224)');
 assert.deepEqual(loc(w.file),[{source:'tmdb',value:'Матрица'}],'the tmdb source writes its own row from its own response; wikidata has none, letterboxd has no Russian title');
 assert.deepEqual(credits(w.file).map(c=>c.person_id),['person:tmdb_actor/11','person:tmdb_director/12'],'credits come from ONE namespace, the TMDB one (ADR 0269 amendment 2026-12-24); no Letterboxd persons are added');
 assert.equal(rows(file0(w),"SELECT COUNT(*) AS n FROM person WHERE id NOT LIKE 'person:tmdb_%'")[0].n,0);
 const st=states(w.file);
 assert.equal(st['core:letterboxd:0'],'complete');assert.equal(st['core:tmdb:0'],'complete');
 assert.equal(st['localization:tmdb:0'],'complete');assert.equal(st['localization:wikidata:0'],'complete_with_gaps');assert.equal(st['localization:letterboxd:0'],'not_applicable','a source with no typed title coverage is neither a failure nor a verified absence');
 assert.equal(st['credits:tmdb:0'],'complete');assert.equal(st['credits:letterboxd:0'],'not_applicable');
 assert.equal(filmJson(w.file).agreedAnchorDigest,filmJson(w.file).anchorDigest,'the agreement is recorded for the exact anchors');
 assert.ok(rows(w.file,`SELECT metadata_at FROM film_sync_state WHERE film_id='${FILM}'`)[0].metadata_at,'metadata_at is set only when every core field is non-blank');
 const idle=await step(w,up,at(12));
 assert.equal(idle.state,'idle','completed parts are not fetched again on a schedule');
 assert.equal(up.calls.length,4);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending'")[0].n,0,'the producer\'s own writes wake nothing (zero inbox changes)');
}
function file0(w){return w.file;}

// ---- AIR-696: a Wikidata 403 is a transport deferral; the normal retry later writes the localization ----
{
 const w=await world();
 await step(w,upstream({}));// the anchor check raises the plan epoch
 const row=()=>rows(w.file,"SELECT status,failures,pending_since,retry_at,transport_streak FROM catalog_enrichment_state WHERE part='localization' AND source='wikidata'")[0];
 const first=await step(w,upstream({wd:'forbidden'}),at(11));
 assert.equal(first.state,'done');
 const afterForbidden=row();
 assert.equal(afterForbidden.status,'due','a 403 leaves the unit due');
 assert.equal(afterForbidden.failures,0,'a 403 is transport: no failure is charged');
 assert.ok(afterForbidden.retry_at,'the backoff keeps its place with a retry_at');
 assert.ok(afterForbidden.pending_since,'pending_since is set by the first transport outcome');
 assert.equal(loc(w.file).filter(r=>r.source==='wikidata').length,0,'a 403 fabricates no localization and no absence');
 // before its retry the source is not asked again (no hot loop)
 const early=upstream({wd:['Матрица']});
 await step(w,early,at(12));
 assert.ok(!early.calls.some(url=>url.startsWith('https://query.wikidata.org/')),'no request to Wikidata before its retry_at');
 assert.equal(row().pending_since,afterForbidden.pending_since,'pending_since is preserved through the deferral');
 // the eligible normal retry succeeds: the unit settles with durable progress
 sqlite(w.file,`UPDATE catalog_enrichment_state SET retry_at='${at(-1)}' WHERE part='localization' AND source='wikidata'`);
 const retry=upstream({wd:['Матрица']});
 await step(w,retry,at(100));
 assert.ok(retry.calls.some(url=>url.startsWith('https://query.wikidata.org/')),'the eligible retry asks Wikidata again');
 assert.ok(['complete','complete_with_gaps'].includes(row().status),'the unit settles after the 200');
 assert.deepEqual(loc(w.file).filter(r=>r.source==='wikidata'),[{source:'wikidata',value:'Матрица'}],'the localization is written from the 200 answer only');
 assert.equal(row().failures,0);
}

// ---- AIR-631 (PV1, ADR 0214 decision 4): the real C1 path DECLARES each core field it fills, so the first declared write after activation is attributed (planning is unchanged) ----
{
 const w=await world();
 const up=upstream({});
 await step(w,up);
 // at mode `off` (the migration default) the declaration is ignored: today's rows, no field row
 assert.equal(rows(w.file,'SELECT mode FROM film_metadata_provenance_control')[0].mode,'off');
 sqlite(w.file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=2,updated_at='"+T+"',updated_by='test'");
 const done=await step(w,up,at(11));
 assert.equal(done.state,'done');
 const fieldRows=rows(w.file,`SELECT field,tier,source,origin,anchor_scheme,anchor_value,agreement,observed_at,language,language_basis FROM film_metadata_field WHERE film_id='${FILM}' ORDER BY field`);
 assert.deepEqual(fieldRows.map(row=>row.field),['genres','poster','runtime','synopsis','url','year'],'every field the core write filled is attributed');
 assert.ok(fieldRows.every(row=>row.tier==='automatic'&&row.origin==='catalog_enrichment'&&row.agreement==='confirmed'),'declared by the producer, agreement recorded');
 // ADR 0224 on the REAL writer: on a blank field the verified Russian TMDB synopsis and poster outrank the assumed-English synopsis and the unlabelled poster of Letterboxd, and are persisted with their verified tag
 assert.deepEqual(fieldRows.filter(row=>['synopsis','poster'].includes(row.field)).map(row=>[row.field,row.source,row.anchor_scheme,row.anchor_value,row.language,row.language_basis]),[['poster','tmdb','tmdb','603','ru','explicit'],['synopsis','tmdb','tmdb','603','ru','explicit']]);
 // every other field keeps the fixed provider order (Letterboxd under its anchor) and carries no language
 assert.deepEqual(fieldRows.filter(row=>!['synopsis','poster'].includes(row.field)).map(row=>[row.field,row.source,row.anchor_scheme,row.anchor_value,row.language,row.language_basis]),['genres','runtime','url','year'].map(field=>[field,'letterboxd','letterboxd','abc',null,null]));
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata_history')[0].n,0,'a fill adds no history');
 {// Letterboxd is the only observation (TMDB unavailable): its synopsis is persisted as ASSUMED English by the real writer, never as an explicit tag, and no other field carries a language
  const lb=await world();
  await step(lb,upstream({tm:'transport'}));
  sqlite(lb.file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=2,updated_at='"+T+"',updated_by='test'");
  await step(lb,upstream({tm:'transport'}),at(11));
  const persisted=rows(lb.file,`SELECT field,source,language,language_basis FROM film_metadata_field WHERE film_id='${FILM}' ORDER BY field`);
  assert.deepEqual(persisted.find(row=>row.field==='synopsis'),{field:'synopsis',source:'letterboxd',language:'en',language_basis:'assumed'});
  assert.ok(persisted.filter(row=>row.field!=='synopsis').every(row=>row.language===null&&row.language_basis===null),'no other field carries a language');
 }
 {// provenance mode `off` and an absent schema: the declaration is ignored and today's values are written, no field row
  const off=await world();
  await step(off,upstream({}));await step(off,upstream({}),at(11));
  assert.equal(rows(off.file,'SELECT COUNT(*) AS n FROM film_metadata_field')[0].n,0);
  assert.equal(rows(off.file,`SELECT synopsis FROM film_metadata WHERE film_id='${FILM}'`)[0].synopsis,'tm synopsis','the flat values are the same at off');
 }
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending'")[0].n,0,'the producer\'s own provenance rows wake nothing');
}
{
 // the same path at `off`: the declaration is ignored and no provenance is written
 const w=await world();
 const up=upstream({});
 await step(w,up);await step(w,up,at(11));
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata_field')[0].n,0,'`off` writes no field row');
 assert.equal(meta(w.file).year,1999);
}

// ---- paused or inactive: nothing happens before a request ----
{
 const w=await world();
 await step(w,upstream({}));
 await S.pauseControl(w.env,{expectedRevision:rows(w.file,'SELECT revision FROM catalog_enrichment_control')[0].revision,by:'owner',at:at(20)});
 const up=upstream({});
 assert.deepEqual(await step(w,up,at(21)),{state:'not_active'});assert.equal(up.calls.length,0,'no request after a pause');
 assert.equal(meta(w.file),null);
 const stale=await world();
 await step(stale,upstream({}));
 assert.equal((await step(stale,upstream({}),at(11),{generation:stale.generation-1})).state,'not_active','a stale generation does nothing');
 const none=await world({control:false});
 assert.equal((await step(none,upstream({}),at(11))).state,'not_active','no control row: dormant');
}

// ---- Letterboxd unavailable: TMDB waits for core; its credits (ADR 0269 amendment 2026-12-24) and its own localization row needs only its own anchor ----
{
 const w=await world();
 await step(w,upstream({lb:'transport'}));
 const up=upstream({lb:'transport'});
 const result=await step(w,up,at(11));
 assert.equal(result.state,'done');assert.deepEqual(result.report.transport.map(t=>t.source),['letterboxd']);
 assert.equal(meta(w.file),null,'TMDB core waits for the earlier source');
 assert.deepEqual(credits(w.file).map(c=>c.person_id),['person:tmdb_actor/11','person:tmdb_director/12'],'TMDB credits do not wait for Letterboxd');
 assert.deepEqual(loc(w.file),[{source:'tmdb',value:'Матрица'}],'a source\'s own localization row needs only that source\'s anchor');
 const lbRow=PR.rowView(rows(w.file,"SELECT * FROM catalog_enrichment_state WHERE part='core' AND source='letterboxd'")[0]);
 assert.equal(lbRow.status,'due');assert.equal(lbRow.pendingSince,at(11),'pending_since is set by the first upstream transport outcome');assert.equal(lbRow.transportStreak,1);assert.equal(lbRow.failures,0,'transport consumes no failure');
 assert.ok(lbRow.retryAt>at(11),'the backoff keeps its place and sets retry_at');
 // not asked again before its retry: this tick is a local skip, pending_since stays
 const early=upstream({lb:'transport'});
 await step(w,early,at(12));
 assert.ok(!early.calls.some(url=>url.startsWith('https://boxd.it/')),'no request to a source before its retry_at');
 // 72 h of upstream transport: TMDB fills what it waited for, listed and unconfirmed
 sqlite(w.file,`UPDATE catalog_enrichment_state SET pending_since='${at(-73*3600)}',retry_at='${at(-1)}' WHERE part='core' AND source='letterboxd'`);
 const late=await step(w,upstream({lb:'transport'}),at(100));
 assert.equal(late.state,'done');
 assert.equal(meta(w.file).year,1999);assert.equal(meta(w.file).synopsis,'tm synopsis','TMDB filled the fields through its own anchor');
 const j=filmJson(w.file);
 assert.equal(j.fallbackFill.length,6);assert.equal(j.fallbackFill[0].waitedFor,'letterboxd');
 assert.equal(j.unconfirmedAgreement.length,6,'no confirmed agreement: every field is listed for owner review');
 // a source that recovers later overwrites nothing
 const recovered=await step(w,upstream({}),at(200));
 assert.equal(meta(w.file).synopsis,'tm synopsis','fill-only: the later Letterboxd answer overwrites nothing');
 void recovered;
}

// ---- a 404 of Letterboxd grants no fallback, however old ----
{
 const w=await world();
 await step(w,upstream({lb:'404'}));
 await step(w,upstream({lb:'404'}),at(11));
 sqlite(w.file,`UPDATE catalog_enrichment_state SET pending_since='${at(-500*3600)}',retry_at=NULL WHERE part='core' AND source='letterboxd'`);
 await step(w,upstream({lb:'404'}),at(500));
 assert.equal(meta(w.file),null,'core waits for the owner: a failed source grants no fallback');
 const row=PR.rowView(rows(w.file,"SELECT * FROM catalog_enrichment_state WHERE part='core' AND source='letterboxd'")[0]);
 assert.ok(row.failures>=1&&row.failureClass==='repairable','a 404 is availability: a repairable failure, never a retirement');
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM tmdb_retirement_decision')[0].n,0);
}

// ---- a page disagreement stops every source and writes nothing ----
{
 const w=await world();
 await step(w,upstream({}));
 const up=upstream({lb:lbPage({tmdb:['999']})});
 const result=await step(w,up,at(11));
 assert.deepEqual([result.state,result.reason],['blocked','identity_disagreement']);
 assert.equal(meta(w.file),null);assert.deepEqual(credits(w.file),[]);assert.deepEqual(loc(w.file),[],'no source writes anything for that Film');
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='film'")[0].status,'identity_disagreement');
 assert.equal(filmJson(w.file).disagreement.reasons[0],'tmdb_differs');
 const again=upstream({});
 assert.deepEqual([(await step(w,again,at(12))).state],['blocked']);assert.equal(again.calls.length,0,'blocked until an anchor changes or the owner retries: no request');
}

// ---- a Film with no Letterboxd anchor needs no agreement; none is invented ----
{
 const w=await world({lid:null});
 await step(w,upstream({}));
 const up=upstream({});
 const result=await step(w,up,at(11));
 assert.equal(result.state,'done');
 assert.ok(!up.calls.some(url=>/boxd\.it|letterboxd\.com/.test(url)),'no Letterboxd fetch without a trusted Letterboxd claim');
 assert.equal(meta(w.file).synopsis,'tm synopsis');
 assert.deepEqual(credits(w.file).map(c=>c.person_id),['person:tmdb_actor/11','person:tmdb_director/12'],'TMDB credits use TMDB person ids');
 assert.ok(credits(w.file).every(c=>/^person:tmdb_(actor|director)\//.test(c.person_id)));
 assert.equal(states(w.file)['core:letterboxd:0'],undefined,'a source without an anchor has no rows');
}

// ---- a Letterboxd-only Film (no TMDB claim) from Letterboxd alone; the TMDB id on the page is only a hint ----
{
 const w=await world({tmdb:null});
 sqlite(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3b',1,1,1,'${T}') ON CONFLICT(scope) DO NOTHING;INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at) VALUES ('${FILM}','film','*',0,'active','${T}','${T}');`);
 const gen=rows(w.file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const ctx={...w,generation:gen};
 await step(ctx,upstream({}));
 const up=upstream({});
 const result=await step(ctx,up,at(11));
 assert.equal(result.state,'done');
 assert.ok(!up.calls.some(url=>/themoviedb|wikidata/.test(url)),'nothing is fetched from a source without an anchor');
 assert.equal(meta(w.file).year,1999);
 assert.deepEqual(result.report.hints,[{kind:'page_tmdb_id',values:['603']}],'a TMDB id on the page is an identity hint, never a claim');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_external_id WHERE scheme='tmdb'")[0].n,0,'no claim was written');
}

// ---- a large cast: chunks of at most 50, every credit, Persons created first ----
{
 const w=await world({lid:null});
 await step(w,upstream({}));
 const cast=Array.from({length:140},(_,i)=>({id:1000+i,name:'N'+i,order:i}));
 const up=upstream({tm:movie({credits:{cast,crew:[{id:5,name:'D1',job:'Director'},{id:6,name:'D2',job:'Director'}]}})});
 const result=await step(w,up,at(11));
 assert.equal(result.report.creditsComplete,true);
 assert.equal(credits(w.file).length,142,'every supported credit: no 10/20/30 cap');
 const slots=rows(w.file,"SELECT slot,status FROM catalog_enrichment_state WHERE part='credits' ORDER BY slot");
 assert.deepEqual(slots,[{slot:0,status:'complete'},{slot:1,status:'complete'},{slot:2,status:'complete'}],'one state row per chunk of at most 50');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM person WHERE id LIKE 'person:tmdb_actor/%'")[0].n,140);
 assert.deepEqual(rows(w.file,"SELECT ordinal FROM film_person_credit WHERE role='actor' ORDER BY ordinal LIMIT 3"),[{ordinal:0},{ordinal:1},{ordinal:2}]);
}

// ---- fill-only and the metadata lock ----
{
 const w=await world({lid:null});
 sqlite(w.file,`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${FILM}',1,2005,'[]','{}','${T}');`);
 await step(w,upstream({}));
 await step(w,upstream({}),at(11));
 const m=meta(w.file);
 assert.equal(m.year,2005,'a stored value is never overwritten');assert.equal(m.synopsis,'tm synopsis','a blank one is filled');
 const locked=await world({lid:null});
 sqlite(locked.file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','metadata','reviewed','owner',NULL,NULL,NULL,'owner',NULL,NULL,NULL,0,'none','${T}');`);
 await step(locked,upstream({}));
 const result=await step(locked,upstream({}),at(11));
 assert.equal(meta(locked.file),null,'an owner-locked metadata dimension is never written');
 assert.equal(result.state,'done');
}
// ---- unreadable sections back off; source recovery wakes the deferred repairable items of other Films ----
{
 const w=await world({lid:null});
 await step(w,upstream({}));
 const bad=upstream({tm:movie({translations:{}})});
 await step(w,bad,at(11));
 const row=PR.rowView(rows(w.file,"SELECT * FROM catalog_enrichment_state WHERE part='localization' AND source='tmdb'")[0]);
 assert.deepEqual([row.status,row.failures,row.failureClass,row.reason],['due',1,'repairable','unreadable_translations'],'a malformed translation section is a counted repairable failure');
 assert.ok(row.retryAt>at(11),'and it backs off: no immediate endless retry ('+row.retryAt+')');
 const again=upstream({});
 const quiet=await step(w,again,at(12));
 assert.ok(!again.calls.some(url=>url.includes('themoviedb')),'nothing is asked again before the retry: '+quiet.state);
 const noCredits=await world({lid:null});
 await step(noCredits,upstream({}));
 await step(noCredits,upstream({tm:movie({credits:undefined})}),at(11));
 const credits=PR.rowView(rows(noCredits.file,"SELECT * FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'")[0]);
 assert.deepEqual([credits.failures,credits.reason],[1,'unreadable_credits'],'an unreadable credits section is never read as an empty set');
 assert.ok(credits.retryAt>at(11));
 assert.deepEqual(credits.status,'due');assert.equal(rows(noCredits.file,'SELECT COUNT(*) AS n FROM film_person_credit')[0].n,0);
 // source recovery: per part, bounded. A valid section wakes only the deferred repairable items of THAT part and source in other Films, and only items whose last attempt is old enough.
 const rec=await world({lid:null});
 const OLD='2026-11-26T08:00:00.000Z',FAR='2099-01-01T00:00:00.000Z';
 sqlite(rec.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900',2,NULL,'O','${T}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,failures,retry_at,due_since,updated_at) VALUES
  ('film:tmdb:900','core','tmdb',0,'deferred_repair','repairable',7,'${FAR}','${T}','${OLD}'),
  ('film:tmdb:900','localization','tmdb',0,'deferred_repair','repairable',7,'${FAR}','${T}','${OLD}'),
  ('film:tmdb:900','credits','tmdb',0,'deferred_repair','repairable',7,'${FAR}','${T}','${at(5)}'),
  ('film:tmdb:900','core','letterboxd',0,'deferred_repair','repairable',7,'${FAR}','${T}','${OLD}');`);
 await step(rec,upstream({}));
 // this Film's translations are UNREADABLE: its core and credits are valid, its localization is not
 // (a Russian entry without a string title: the title is malformed while the synopsis and the rest of the core observation are verified)
 await step(rec,upstream({tm:movie({translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{overview:'x'}}]}})}),at(11));
 const retry=part=>rows(rec.file,`SELECT retry_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:900' AND source='tmdb' AND part='${part}'`)[0].retry_at;
 assert.equal(retry('core'),null,'a valid core section wakes the deferred core items of other Films');
 assert.equal(retry('localization'),FAR,'an UNRELATED section does not wake it: this response\'s translations were unreadable');
 assert.equal(retry('credits'),FAR,'the bound: an item attempted a moment ago is not woken, so repeated successes cannot hot-loop it');
 // a response whose translations section is missing leaves the core observation unverified: it wakes NO deferred core repair of another Film
 sqlite(rec.file,`UPDATE catalog_enrichment_state SET retry_at='${FAR}',updated_at='${OLD}' WHERE film_id='film:tmdb:900'`);
 await step(rec,upstream({tm:movie({translations:{}})}),at(12));
 assert.equal(retry('core'),FAR,'an incomplete core observation is not a source recovery: it wakes nothing');
 assert.equal(rows(rec.file,"SELECT retry_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:900' AND source='letterboxd'")[0].retry_at,FAR,'another source is not woken');
 // repeated identical malformed responses reach quarantine, and a good response recovers the part
 const rep=await world({lid:null});
 await step(rep,upstream({}));
 for(let i=0;i<6;i++){
  sqlite(rep.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='localization' AND source='tmdb'");
  await step(rep,upstream({tm:movie({translations:{}})}),at(20+i));
 }
 const quarantined=PR.rowView(rows(rep.file,"SELECT * FROM catalog_enrichment_state WHERE part='localization' AND source='tmdb'")[0]);
 assert.deepEqual([quarantined.status,quarantined.failures,quarantined.failureClass],['deferred_repair',6,'repairable'],'six identical malformed translations reach quarantine, they do not stay at one failure');
 assert.ok(quarantined.retryAt>at(25),'with a backoff');
 assert.equal(quarantined.codeVersion,PR.CODE_VERSION,'the attempt records the running code version');
 sqlite(rep.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='localization' AND source='tmdb'");
 await step(rep,upstream({}),at(40));
 const recovered=PR.rowView(rows(rep.file,"SELECT * FROM catalog_enrichment_state WHERE part='localization' AND source='tmdb'")[0]);
 assert.deepEqual([recovered.status,recovered.failures],['complete',0],'a good response recovers the part and clears its counter');
 // the same for an unreadable credits section
 const cr=await world({lid:null});
 await step(cr,upstream({}));
 for(let i=0;i<6;i++){sqlite(cr.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='credits' AND source='tmdb'");await step(cr,upstream({tm:movie({credits:undefined})}),at(20+i));}
 assert.deepEqual(rows(cr.file,"SELECT status,failures FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'"),[{status:'deferred_repair',failures:6}]);
}
// AIR-946: one guarded wake per fetch round, with an independent oldest-first allowance per valid pair.
{
 const w=await world({lid:null});
 await step(w,upstream({}));
 const now=at(11),cutoff=at(11-900),future=at(3600);
 const wake=[];
 w.env.DB=d1Standin(w.file,{onQuery:text=>{if(text.startsWith('UPDATE catalog_enrichment_state SET retry_at=NULL,updated_at='))wake.push(text);}});
 const seed=sqlite(w.file,`
  WITH RECURSIVE ids(i) AS (VALUES(900) UNION ALL SELECT i+1 FROM ids WHERE i<925)
  INSERT INTO film (id,contract_version,original_title,updated_at) SELECT 'film:tmdb:'||i,2,'Other','${T}' FROM ids;
  WITH pairs(p,s) AS (VALUES ('core','tmdb'),('localization','tmdb'),('localization','wikidata'))
  INSERT INTO catalog_enrichment_state (film_id,part,source,status,failure_class,held,refresh_epoch,retry_at,due_since,updated_at)
  SELECT id,p,s,CASE WHEN id='film:tmdb:900' THEN 'due' ELSE 'deferred_repair' END,
   CASE WHEN id='film:tmdb:901' THEN 'transport' ELSE 'repairable' END,id='film:tmdb:904',7,
   CASE WHEN id='film:tmdb:902' THEN '${now}' ELSE '${future}' END,'${T}',
   CASE WHEN id='film:tmdb:903' THEN '${at(12-900)}' WHEN id='film:tmdb:925' THEN '${at(-1000)}' ELSE '${cutoff}' END
  FROM film,pairs WHERE id<>'${FILM}' ORDER BY id;`);
 assert.equal(seed.status,0,seed.stderr);
 await step(w,upstream({}),now);
 assert.equal(wake.length,1);
 assert.match(sqlite(w.file,'EXPLAIN QUERY PLAN '+wake[0]).stdout,/SEARCH catalog_enrichment_state USING INDEX catalog_enrichment_state_repair/);
 const woken=()=>rows(w.file,`SELECT part,source,COUNT(*) AS n,SUM(held) AS held,MIN(refresh_epoch) AS epoch FROM catalog_enrichment_state WHERE film_id<>'${FILM}' AND retry_at IS NULL GROUP BY part,source ORDER BY part,source`);
 const expected=n=>[['core','tmdb'],['localization','tmdb'],['localization','wikidata']].map(([part,source])=>({part,source,n,held:1,epoch:7}));
 assert.deepEqual(woken(),expected(20));
 assert.deepEqual(rows(w.file,`SELECT DISTINCT film_id FROM catalog_enrichment_state WHERE film_id<>'${FILM}' AND retry_at IS NOT NULL ORDER BY film_id`).map(r=>r.film_id),
  [900,901,902,903,923,924].map(id=>'film:tmdb:'+id),'filter before ranking; oldest first, rowid breaks ties');
 // Replay the actual statement: later successes reach the tail, but a lost lease before commit wakes nothing.
 for(const race of ["UPDATE projection_run SET lease_id='lost-lease' WHERE projection='catalog_enrichment'",
  `UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1 WHERE film_id='${FILM}' AND part='film'`]){
  assert.deepEqual(rows(w.file,`BEGIN; ${race}; ${wake[0]}; SELECT changes() AS n; ROLLBACK`),[{n:0}]);
 }
 assert.equal(sqlite(w.file,`UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',retry_at='${future}',updated_at='${cutoff}' WHERE film_id='${FILM}' AND part='core' AND source='tmdb'; ${wake[0]};`).status,0);
 assert.deepEqual(woken(),expected(22));
 assert.equal(rows(w.file,`SELECT retry_at FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0].retry_at,future);
}
// ---- the persisted credits plan has an explicit completeness invariant ----
{
 const cast=n=>Array.from({length:n},(_,i)=>({id:5000+i,name:'N'+i,order:i}));
 const big=movie({credits:{cast:cast(140),crew:[{id:1,name:'D',job:'Director'}]}});
 const tmdbCalls=up=>up.calls.filter(url=>url.includes('themoviedb')).length;
 const plan=file=>rows(file,"SELECT slot,status,json_extract(expected_json,'$.total') AS total,json_extract(expected_json,'$.digest') AS digest FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb' AND status<>'not_applicable' ORDER BY slot");
 // a plan is published atomically: after a budget stop inside chunk 0 EVERY chunk row exists with one digest and the total
 const w=await world({lid:null});
 await step(w,upstream({}));
 let units=0;
 const first=upstream({tm:big});
 const stopped=await step(w,first,at(11),{budget:{canStart:()=>++units<=3}});
 assert.equal(stopped.state,'partial');
 const published=plan(w.file);
 assert.deepEqual(published.map(row=>row.slot),[0,1,2],'the whole plan is published before the first Person unit');
 assert.ok(published.every(row=>row.total===3&&row.digest===published[0].digest),'one digest and the total on every slot');
 assert.ok(rows(w.file,'SELECT COUNT(*) AS n FROM film_person_credit')[0].n<141);
 // a PREFIX is not a plan: with slots 1 and 2 missing the part is never resumed from slot 0 alone and never reported complete; it is refetched and republished
 sqlite(w.file,"DELETE FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb' AND slot>0");
 const before=tmdbCalls(first);
 const healed=await step(w,first,at(12));
 assert.ok(tmdbCalls(first)>before,'a partial prefix is not resumed: the source is fetched again');
 assert.equal(healed.report.creditsComplete,true);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_person_credit')[0].n,141,'every credit, not the persisted prefix');
 assert.deepEqual(plan(w.file).map(row=>row.slot),[0,1,2]);
 // a source_changed re-arm during partial progress invalidates the old plan: it is refetched, never resumed
 const x=await world({lid:null});
 await step(x,upstream({}));
 let n2=0;
 const upX=upstream({tm:big});
 await step(x,upX,at(11),{budget:{canStart:()=>++n2<=3}});
 assert.equal(plan(x.file).length,3);
 const generation=rows(x.file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 sqlite(x.file,`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,cause_digest,armed_at) VALUES ('source_changed','${FILM}','tmdb','credits',1,'pending','${'9'.repeat(64)}','${at(12)}');`);
 const [signal]=(await S.runnableSignals(x.env,{now:at(13)})).filter(item=>item.kind==='source_changed');
 assert.equal((await S.consumeSignal(x.env,{signal,generation,leaseId:x.leaseId,now:at(13)})).consumed,true);
 assert.equal(rows(x.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE part='credits' AND expected_json IS NOT NULL").n??rows(x.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE part='credits' AND expected_json IS NOT NULL")[0].n,0,'the re-arm cleared every persisted plan of the part');
 const callsBefore=tmdbCalls(upX);
 const redone=await step(x,upX,at(14));
 assert.ok(tmdbCalls(upX)>callsBefore,'the changed source is fetched before anything resumes');
 assert.equal(redone.report.creditsComplete,true);
 // a plan of a different size replaces the old one: the old slots beyond the new total are superseded, never mixed in
 const y=await world({lid:null});
 await step(y,upstream({}));
 await step(y,upstream({tm:big}),at(11));
 assert.equal(plan(y.file).length,3);
 sqlite(y.file,"UPDATE catalog_enrichment_state SET status='due',expected_json=NULL WHERE part='credits'");
 await step(y,upstream({tm:movie({credits:{cast:cast(20),crew:[]}})}),at(12));
 assert.deepEqual(plan(y.file).map(row=>row.slot),[0],'a smaller plan replaces the old one');
 assert.equal(rows(y.file,"SELECT status FROM catalog_enrichment_state WHERE part='credits' AND slot=2")[0].status,'not_applicable','old slots of another plan are superseded');
 // more than 200 ACTUAL stored credits, end to end
 const z=await world({lid:null});
 await step(z,upstream({}));
 const huge=await step(z,upstream({tm:movie({credits:{cast:cast(230),crew:[{id:1,name:'D',job:'Director'}]}})}),at(11));
 assert.equal(huge.report.creditsComplete,true);
 assert.equal(rows(z.file,'SELECT COUNT(*) AS n FROM film_person_credit')[0].n,231,'231 credits stored for one Film: no 200-credit storage cap');
 assert.deepEqual(plan(z.file).map(row=>row.slot),[0,1,2,3,4],'five chunks of at most 50');
}

// ---- the state-row effects are fenced by the resolved identity and the plan epoch the plan was read at ----
{
 // an anchor change (the plan epoch of the Film moves) while the fetch is in flight: the stale plan writes no part row and applies no canonical unit
 const w=await world();
 await step(w,upstream({}));                       // the anchor check opens the plan
 const before=JSON.stringify(rows(w.file,'SELECT part,source,slot,status,refresh_epoch,plan_epoch FROM catalog_enrichment_state ORDER BY 1,2,3'));
 const appliedBefore=rows(w.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n;
 const up=upstream({});
 const moving=async url=>{if(String(url).startsWith('https://api.themoviedb.org/'))sqlite(w.file,`UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1 WHERE film_id='${FILM}' AND part='film'`);return up(url);};
 moving.calls=up.calls;
 const out=await step(w,moving,at(12));
 const after=rows(w.file,'SELECT part,source,slot,status,refresh_epoch,plan_epoch FROM catalog_enrichment_state ORDER BY 1,2,3');
 assert.equal(meta(w.file),null,'the stale plan wrote no metadata');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,appliedBefore,'and no canonical unit was applied (every unit answered stale; its reservation is abandoned)');
 assert.ok(out.report.units.length>=1&&out.report.units.every(unit=>unit.state==='stale'),'every unit is stale, none failed the Film');
 const partRows=after.filter(row=>row.part!=='film'&&row.part!=='release'); // the release part is never due
 assert.ok(partRows.length>0&&partRows.every(row=>row.status==='due'&&row.refresh_epoch===0),'the part rows created before the move stay due and untouched: nothing was settled by the stale plan: '+JSON.stringify(partRows.map(row=>row.status)));
 void before;
}
// a merged Film: the retired Film receives no state row at all
{
 const w=await world();
 await step(w,upstream({}));
 const up=upstream({});
 const merging=async url=>{if(String(url).startsWith('https://api.themoviedb.org/'))sqlite(w.file,"INSERT OR IGNORE INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:survivor',2,NULL,'S','"+at(1)+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FILM+"','film:survivor','"+at(1)+"')");return up(url);};
 merging.calls=up.calls;
 const snapshot=JSON.stringify(rows(w.file,'SELECT part,source,slot,status,refresh_epoch FROM catalog_enrichment_state ORDER BY 1,2,3'));
 await step(w,merging,at(12));
 const settled=rows(w.file,"SELECT part,status FROM catalog_enrichment_state WHERE part NOT IN ('film','release') AND status NOT IN ('due')");
 assert.deepEqual(settled,[],'a Film that was merged during the plan has no part row settled by that plan');
 void snapshot;
 assert.equal(meta(w.file),null);
}

// ---- the ANCHOR SET fences the state publication: an anchor change commits while its inbox event is still pending ----
{
 const w=await world();
 await step(w,upstream({}));                       // the anchor check opens the plan
 const up=upstream({});
 // a competing identity writer adds a second trusted tmdb-independent anchor value change: the Film's trusted claims change while the plan is in flight
 const racing=async url=>{if(String(url).startsWith('https://api.themoviedb.org/'))sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");return up(url);};
 racing.calls=up.calls;
 const out=await step(w,racing,at(12));
 const pending=rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='anchor_changed' AND subject='"+FILM+"' AND state='pending'")[0].n;
 assert.ok(pending>=1,'the anchor change is still an unconsumed inbox event');
 assert.equal(meta(w.file),null,'the plan whose anchors changed wrote no metadata');
 const settled=rows(w.file,"SELECT part,status FROM catalog_enrichment_state WHERE part NOT IN ('film','release') AND status NOT IN ('due')");
 assert.deepEqual(settled,[],'and settled no part row as current: '+JSON.stringify(out.state));
 assert.ok((out.report?.units||[]).every(unit=>unit.state==='stale'),'every unit answered stale, none failed the Film');
}

// ---- AIR-684: the Discovery scope against the ACTUAL persisted state of the common producer ----
// The observer (the Discovery revalidation, ru-RU) and the producer (its own fetch) share ONE pure version projection: the per-part `source_version` the producer stored on completion equals what the observer computes
// from any response of the same movie, whatever the request language. Only VERIFIED sections have a version.
{
 const sv=file=>Object.fromEntries(rows(file,"SELECT part||':'||source||':'||slot AS k,source_version AS v,status FROM catalog_enrichment_state WHERE part<>'film'").map(r=>[r.k,{v:r.v,status:r.status}]));
 const tmOnly=over=>upstream({lb:'404',tm:movie(over),wd:[]});
 const done=async(w,up,from=10)=>{let out;for(let i=0;i<6;i++){out=await step(w,up,at(from+i));if(['idle','not_admitted'].includes(out.state))break;}return out;};
 const wakes=[];
 globalThis.CatalogEnrichmentRunner={hasRunnable:async()=>{wakes.push('has');return true;},kick:async()=>{wakes.push('kick');}};
 const planEpoch=w=>rows(w.file,`SELECT plan_epoch FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='film'`)[0].plan_epoch;
 const observe=async(w,m)=>{const out=await D.emitSourceChanged(w.env,{tmdbId:'603',movie:m,at:at(50)});return out;};
 const pending=(w,kind='source_changed')=>rows(w.file,`SELECT part,state,version FROM enrichment_signal WHERE kind='${kind}' AND subject='${FILM}' ORDER BY part`);
 const consumeAll=async(w,now=at(60))=>{const out=[];for(const signal of (await S.runnableSignals(w.env,{now})).filter(s=>s.kind==='source_changed')){out.push((await S.consumeSignal(w.env,{signal,generation:w.generation,leaseId:w.leaseId,now})).consumed);}return out;};

 // 1. admission -> consume (the world does it) -> the common producer completes core, credits and the typed Russian title; the persisted versions are the observer's
 const w=await world({lid:null,scope:'discovery'});
 assert.deepEqual(rows(w.file,`SELECT scope FROM catalog_enrichment_member WHERE film_id='${FILM}'`),[{scope:'discovery'}],'the discovery admitted signal created the retained discovery membership');
 const live=upstream({lb:'404'});
 await done(w,live);
 const after=sv(w.file);
 assert.equal(after['core:tmdb:0'].status,'complete');assert.equal(after['credits:tmdb:0'].status,'complete');assert.equal(after['localization:tmdb:0'].status,'complete');
 const observerRu=await D.tmdbPartVersions(movie({overview:'ru overview',poster_path:'/ru.jpg',genres:[{id:28,name:'Боевик'}]}),603);
 assert.equal(after['core:tmdb:0'].v,observerRu.core,'core: the producer stored exactly the version an observer computes, whatever the request language');
 assert.equal(after['localization:tmdb:0'].v,observerRu.localization,'localization');
 assert.equal(after['credits:tmdb:0'].v,observerRu.credits,'credits: persisted on completion of the expected set');
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_localization_source WHERE film_id='${FILM}'`)[0].n>=1,true);
 const calls0=live.calls.filter(url=>url.startsWith('https://api.themoviedb.org/')).length;

 // 2. an identical COMPLETE response of ANOTHER request language, from an enriched Film that has no prior observer row: nothing is written at all (no pending row, no wake, no plan epoch change), and nothing is refetched
 const epoch0=planEpoch(w);wakes.length=0;
 assert.deepEqual(await observe(w,movie({overview:'ru overview',poster_path:'/ru.jpg',genres:[{id:28,name:'Боевик'}]})),{state:'unchanged',parts:[]},'the applied state already says the same thing');
 assert.deepEqual(pending(w),[],'no signal row');assert.deepEqual(wakes,[],'no wake');assert.equal(planEpoch(w),epoch0,'no plan epoch change');
 assert.deepEqual(await consumeAll(w),[],'nothing to consume');
 const idle=await step(w,live,at(70));
 assert.equal(idle.state,'idle');assert.equal(live.calls.filter(url=>url.startsWith('https://api.themoviedb.org/')).length,calls0,'no refetch for an unchanged observation');

 // 3. changed credits: only the credits part reopens and the producer fetches again; core and localization stay complete
 const changedCredits=movie({credits:{cast:[{id:11,name:'T Neo',order:0},{id:99,name:'New',order:1}],crew:[{id:12,name:'T Lana',job:'Director'}]}});
 assert.deepEqual((await observe(w,changedCredits)),{state:'written',parts:['credits']},'a changed credit set while the part is complete at another version');
 assert.deepEqual(wakes,['has','kick'],'and it wakes the idle producer');
 assert.deepEqual(await consumeAll(w,at(80)),[true]);
 assert.equal(sv(w.file)['credits:tmdb:0'].status,'due');assert.equal(sv(w.file)['core:tmdb:0'].status,'complete');assert.equal(sv(w.file)['localization:tmdb:0'].status,'complete');
 const refetch=upstream({lb:'404',tm:changedCredits});
 await done(w,refetch,81);
 assert.equal(sv(w.file)['credits:tmdb:0'].status,'complete');
 assert.equal(sv(w.file)['credits:tmdb:0'].v,(await D.tmdbPartVersions(changedCredits,603)).credits,'the new credit set is the stored version');
 assert.ok(credits(w.file).some(c=>c.person_id==='person:tmdb_99'||/99/.test(c.person_id)),'the new credit was written');

 // 4. the first changed observation after completed enrichment (a runtime change) reopens core; the producer refetches and re-stores the version
 assert.deepEqual((await observe(w,movie({runtime:150,credits:changedCredits.credits}))).parts,['core']);
 await consumeAll(w,at(90));
 assert.equal(sv(w.file)['core:tmdb:0'].status,'due','a real change since the completed enrichment is not lost');
 await done(w,upstream({lb:'404',tm:movie({runtime:150,credits:changedCredits.credits})}),91);
 assert.equal(sv(w.file)['core:tmdb:0'].v,(await D.tmdbPartVersions(movie({runtime:150}),603)).core);
 assert.equal(meta(w.file).runtime,136,'a stored value is never overwritten by the refresh (fill-only)');

 // 5. an identical INCOMPLETE coverage still progresses and is never dropped: an equal version with an incomplete part is written, consumed and the part stays due
 sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due' WHERE part='localization' AND source='tmdb'");
 assert.deepEqual(await observe(w,movie({runtime:150,credits:changedCredits.credits})),{state:'written',parts:['localization']});
 await consumeAll(w,at(100));
 assert.equal(sv(w.file)['localization:tmdb:0'].status,'due','an equal version with an incomplete part is not dropped');
 // credits with a superseded slot: the applied check looks at the ACTIVE chunk rows only, and a superseded (not_applicable) row is never reopened by a verified change
 sqlite(w.file,"INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('"+FILM+"','credits','tmdb',7,'not_applicable','superseded_plan','"+T+"','"+T+"')");
 const cv=(await D.tmdbPartVersions(movie({credits:changedCredits.credits}),603)).credits;
 assert.equal((await observe(w,movie({credits:changedCredits.credits}))).parts.includes('credits'),false,'a superseded slot does not make an equal, complete credit set look stale');
 sqlite(w.file,`UPDATE enrichment_signal SET state='pending',version=version+1,cause_digest='${'d'.repeat(64)}' WHERE kind='source_changed' AND subject='${FILM}' AND part='credits'`);
 await consumeAll(w,at(101));
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE film_id='"+FILM+"' AND part='credits' AND slot=7")[0].status,'not_applicable','a superseded slot is not resurrected');
 assert.equal(cv.length,64);
 // the shared Russian-first projection: a synopsis-only change, a poster-only change, the appearance of a Russian value, a genre id change and an unmapped id are observed; response order and the top-level overview are not
 const ru=(over={})=>movie({runtime:150,credits:changedCredits.credits,...over});
 const w2=await world({lid:null,scope:'discovery'});
 await done(w2,upstream({lb:'404',tm:ru()}));
 const base=rows(w2.file,"SELECT source_version AS v,status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0];
 assert.equal(base.status,'complete');assert.equal(base.v,(await D.tmdbPartVersions(ru(),603)).core,'the producer stored the very version an observer computes');
 wakes.length=0;
 const same=ru({overview:'another top-level text',genres:[{id:28,name:'другое имя'}],images:{posters:[{iso_639_1:'ru',file_path:'/ru.jpg',width:600,vote_average:9.9},{iso_639_1:'en',file_path:'/en.jpg',width:900,vote_average:1}]}});
 assert.equal((await D.emitSourceChanged(w2.env,{tmdbId:'603',movie:same,at:at(50)})).state,'unchanged','the top-level overview, the genre names, the votes and the list order are not what is compared');
 assert.deepEqual(wakes,[]);
 const emit=async over=>(await D.emitSourceChanged(w2.env,{tmdbId:'603',movie:ru(over),at:at(51)})).parts;
 assert.deepEqual(await emit({translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Матрица',overview:'revised synopsis'}},{iso_639_1:'en',iso_3166_1:'US',data:{title:'The Matrix',overview:'english synopsis'}}]}}),['core'],'a synopsis-only change');
 assert.deepEqual(await emit({images:{posters:[{iso_639_1:'ru',file_path:'/ru2.jpg',width:700},{iso_639_1:'en',file_path:'/en.jpg',width:900}]}}),['core'],'a poster-only change (the selected Russian poster)');
 assert.deepEqual(await emit({genres:[{id:28,name:'x'},{id:878,name:'y'}]}),['core'],'a genre id change');
 assert.deepEqual(await emit({genres:[{id:28,name:'x'},{id:424242,name:'new'}]}),['core'],'an unmapped id is part of the version');
 // English fallback, then the appearance of a previously absent Russian value
 const w3=await world({lid:null,scope:'discovery'});
 const noRuSynopsis=ru({translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Матрица',overview:''}},{iso_639_1:'en',iso_3166_1:'US',data:{title:'The Matrix',overview:'english synopsis'}}]}});
 await done(w3,upstream({lb:'404',tm:noRuSynopsis}));
 assert.equal(meta(w3.file).synopsis,'english synopsis','Russian verified absent: the tagged English overview is the fallback');
 assert.equal((await D.emitSourceChanged(w3.env,{tmdbId:'603',movie:noRuSynopsis,at:at(50)})).state,'unchanged');
 assert.deepEqual((await D.emitSourceChanged(w3.env,{tmdbId:'603',movie:ru(),at:at(52)})).parts,['core'],'the appearance of a Russian synopsis reopens the part');
 await consumeAll(w3,at(60));
 assert.equal(rows(w3.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'due');
 await done(w3,upstream({lb:'404',tm:ru()}),61);
 assert.equal(meta(w3.file).synopsis,'english synopsis','fill-only: the refresh finds nothing blank; the Russian upgrade of a stored English value is AIR-633 (enforce), not this part');
 assert.equal(rows(w3.file,"SELECT source_version AS v FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].v,(await D.tmdbPartVersions(ru(),603)).core,'the part completed at the observed version and stopped');
 // an unmapped genre id completes the part WITH a visible gap and still has a version
 const w4=await world({lid:null,scope:'discovery'});
 await done(w4,upstream({lb:'404',tm:ru({genres:[{id:28,name:'x'},{id:424242,name:'new'}]})}));
 assert.equal(rows(w4.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'complete_with_gaps');
 assert.match(rows(w4.file,"SELECT gaps_json FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].gaps_json,/genres_unmapped/);
 assert.ok(rows(w4.file,"SELECT source_version AS v FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].v,'a partial mapping still has a version: the table revision reopens it');
 assert.deepEqual(JSON.parse(meta(w4.file).genres_json),['Боевик'],'only mapped words are written, in the existing vocabulary');
}
{
 // 6. verified ABSENCE of a Russian title persists its own comparable version and is dropped without a fetch; a missing or malformed section emits nothing
 const w=await world({lid:null,scope:'discovery'});
 const noRu=movie({translations:{translations:[{iso_639_1:'de',iso_3166_1:'DE',data:{title:'Matrix'}}]}});
 const up=upstream({lb:'404',tm:noRu});
 for(let i=0;i<4;i++)await step(w,up,at(10+i));
 const row=rows(w.file,"SELECT status,source_version AS v FROM catalog_enrichment_state WHERE part='localization' AND source='tmdb'")[0];
 assert.equal(row.status,'complete_with_gaps');
 assert.equal(row.v,(await D.tmdbPartVersions(noRu,603)).localization,'the verified absence has a persisted comparable version');
 assert.deepEqual(await D.emitSourceChanged(w.env,{tmdbId:'603',movie:noRu,at:at(50)}),{state:'unchanged',parts:[]},'the same verified absence is the applied state: nothing is written');
 const calls=up.calls.length;
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='localization' AND source='tmdb'")[0].status,'complete_with_gaps');
 // a Russian title that APPEARS later is a change of the verified coverage
 assert.deepEqual((await D.emitSourceChanged(w.env,{tmdbId:'603',movie:movie(),at:at(55)})).parts,['core','localization'],'a Russian title and a Russian synopsis that appear after a verified absence');
 // missing or malformed sections are not verified coverage: nothing is signalled for them
 const broken=movie({credits:undefined,translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:null}]},runtime:111});
 assert.deepEqual(await D.emitSourceChanged(w.env,{tmdbId:'603',movie:broken,at:at(70)}),{state:'unchanged',parts:[]},'an unreadable translations section leaves both the title and the comparable core unverified; a missing credits section is unverified too');
 const malformed=movie({credits:{cast:[{id:11,name:'A',order:0},{name:'no id'}],crew:[{id:12,name:'D',job:'Director'}]},runtime:112});
 assert.equal((await D.tmdbPartVersions(malformed,603)).credits,null,'a present supported-role entry without an id makes the section unreadable instead of being filtered out of a "complete" set');
 assert.equal((await D.tmdbPartVersions(movie({credits:{cast:[{id:11,name:'A',order:0}],crew:[{name:'D',job:'Director'}]}}),603)).credits,null,'a director without an id');
 assert.equal((await D.tmdbPartVersions(movie({credits:{cast:[{id:11,name:'A',order:0}],crew:[null]}}),603)).credits,null,'a crew entry that is not an object');
 assert.ok((await D.tmdbPartVersions(movie({credits:{cast:[{id:11,name:'A',order:0}],crew:[{id:5,job:'Editor'}]}}),603)).credits,'a crew list without a director is a verified list of its cast (ADR 0219, amendment of 2026-12-26)');
 assert.ok((await D.tmdbPartVersions(movie({credits:{cast:[{id:11,name:'A',order:0}],crew:[{id:12,job:'Director'},{job:'Editor'}]}}),603)).credits,'another job beside a recognized director is not judged');
 // genre ids: a missing or malformed list is unverified coverage (no core version), a present empty list is a valid empty set
 assert.equal((await D.tmdbPartVersions(movie({genres:undefined}),603)).core,null,'a missing genre list');
 assert.equal((await D.tmdbPartVersions(movie({genres:[{id:28},{name:'no id'}]}),603)).core,null,'a malformed genre entry');
 const emptyGenres=await D.tmdbPartVersions(movie({genres:[]}),603);
 assert.ok(/^[0-9a-f]{64}$/.test(emptyGenres.core),'a valid empty genre list is verified coverage');
 assert.notEqual(emptyGenres.core,(await D.tmdbPartVersions(movie({genres:[{id:28,name:'A'}]}),603)).core);
 assert.deepEqual((await D.emitSourceChanged(w.env,{tmdbId:'603',movie:malformed,at:at(71)})).parts,['core','localization'].filter(part=>part==='core'||false),'only the verified sections of a response with a malformed credit entry are signalled');
 assert.equal(up.calls.length,calls);
}
// ---- AIR-684 (review): an INCOMPLETE core observation is never settled, never given a version, never clears a counter and never wakes a repair; valid independent fields still fill ----
{
 const core=file=>PR.rowView(rows(file,"SELECT * FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0]);
 const incomplete={'missing images':{images:undefined},'malformed translations':{translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{overview:{}}}]}},'ambiguous synopsis':{translations:{translations:[{iso_639_1:'ru',iso_3166_1:'UA',data:{title:'Т',overview:'Один'}},{iso_639_1:'ru',iso_3166_1:'BY',data:{title:'Т',overview:'Два'}}]}},
  'missing genres':{genres:undefined},'missing release date':{release_date:undefined},'missing runtime':{runtime:undefined},'unrecognized crew':{credits:{cast:[{id:11,name:'N',order:0}],crew:[{id:12,name:'W',job:'Writer'}]}}};
 for(const [name,over] of Object.entries(incomplete)){
  // a PARTIALLY BLANK Film: the valid sections of the response still fill their fields, the part is repairable and has no version
  const w=await world({lid:null});
  await step(w,upstream({lb:'404'}));
  const out=await step(w,upstream({lb:'404',tm:movie(over)}),at(11));
  const row=core(w.file);
  if(name==='unrecognized crew')continue; // that one concerns credits, not the core observation (below)
  assert.equal(out.state,'done',name);
  assert.notEqual(row.status,'complete',name+': the part is not settled on an incomplete observation');assert.notEqual(row.status,'complete_with_gaps',name);
  assert.equal(row.sourceVersion,null,name+': no version');
  assert.deepEqual([row.failures,row.failureClass,row.reason],[1,'repairable','incomplete_core_coverage'],name+': a counted repairable failure with the existing backoff');
  assert.ok(row.retryAt>at(11),name+': backed off');
  assert.equal(meta(w.file)?.url,'https://www.themoviedb.org/movie/603',name+': the independent url field still fills');
  if(!['missing release date','missing runtime'].includes(name))assert.equal(meta(w.file).year,1999,name+': a valid year still fills');
  assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending'")[0].n,0,name+': nothing is signalled or woken');
 }
 // a FULLY POPULATED Film (every core field stored): an incomplete observation is repairable too, never a silent completion
 const full=await world({lid:null});
 await step(full,upstream({lb:'404'}));
 sqlite(full.file,"UPDATE catalog_enrichment_state SET status='due',source_version=NULL,failures=0 WHERE part='core' AND source='tmdb'");
 await step(full,upstream({lb:'404',tm:movie({images:undefined})}),at(12));
 assert.deepEqual([core(full.file).status,core(full.file).sourceVersion,core(full.file).failures],['due',null,1],'a populated Film: still repairable, no version');
 // repeated: six identical incomplete responses reach the existing quarantine, then a valid response recovers (no new retry mechanism)
 const rep=await world({lid:null});
 await step(rep,upstream({lb:'404'}));
 for(let i=0;i<6;i++){
  sqlite(rep.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='core' AND source='tmdb'");
  await step(rep,upstream({lb:'404',tm:movie({images:undefined})}),at(20+i));
 }
 const quarantined=core(rep.file);
 assert.deepEqual([quarantined.status,quarantined.failures,quarantined.failureClass],['deferred_repair',6,'repairable'],'repeated incomplete observations reach the existing quarantine');
 sqlite(rep.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='core' AND source='tmdb'");
 await step(rep,upstream({lb:'404',tm:movie()}),at(40));
 const healed=core(rep.file);
 assert.deepEqual([healed.status,healed.failures],['complete',0],'a valid observation recovers the part and clears its counter');
 assert.equal(healed.sourceVersion,(await D.tmdbPartVersions(movie(),603)).core,'and it has the version of what was verified');
 // an incomplete response must not erase the VERSION of an already settled part, nor touch an unfetched source: mixed-source rows
 const mix=await world();
 await step(mix,upstream({}));await step(mix,upstream({}),at(11));
 const before=Object.fromEntries(rows(mix.file,"SELECT source,status,source_version AS v,failures FROM catalog_enrichment_state WHERE part='core'").map(r=>[r.source,r]));
 assert.ok(before.letterboxd.v&&before.tmdb.v,'both sources settled with a version');
 sqlite(mix.file,"UPDATE catalog_enrichment_state SET status='due' WHERE part='core' AND source='tmdb'");
 const calls=await step(mix,upstream({tm:movie({images:undefined})}),at(30));
 const after=Object.fromEntries(rows(mix.file,"SELECT source,status,source_version AS v,failures FROM catalog_enrichment_state WHERE part='core'").map(r=>[r.source,r]));
 assert.deepEqual(after.letterboxd,before.letterboxd,'the unfetched Letterboxd row keeps its version, status and counters');
 assert.equal(after.tmdb.v,before.tmdb.v,'the failed observation does not erase the settled version of its own source either');
 assert.equal(after.tmdb.failures,1);assert.equal(calls.report.fetched.includes('letterboxd'),false,'only the due source was fetched');
 // a field with an explicit absence is VERIFIED and settles (the empty-list and null cases are not malformed)
 const blank=await world({lid:null});
 await step(blank,upstream({lb:'404'}));
 await step(blank,upstream({lb:'404',tm:movie({release_date:'',runtime:0,genres:[],poster_path:null,images:{posters:[]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Матрица',overview:''}}]}})}),at(11));
 assert.equal(core(blank.file).status,'complete_with_gaps','explicit absences settle the part with its gaps');assert.ok(core(blank.file).sourceVersion);
 // the approved unmapped-genre case stays distinct: a verified id list with a mapping gap settles WITH a version and the visible gap
 const gap=await world({lid:null});
 await step(gap,upstream({lb:'404'}));
 await step(gap,upstream({lb:'404',tm:movie({genres:[{id:28,name:'x'},{id:424242,name:'new'}]})}),at(11));
 assert.equal(core(gap.file).status,'complete_with_gaps');assert.ok(core(gap.file).sourceVersion);
 // the declarations the producer hands to the writer BEFORE it runs (`metadata.declared`, the shape the AIR-631 writer reads), each bound to the language and basis its observation carried
 const decl=await world({lid:null});
 await step(decl,upstream({lb:'404'}));
 const written=await step(decl,upstream({lb:'404'}),at(11));
 const declared=Object.fromEntries((written.report.declarations||[]).map(item=>[item.field,item]));
 assert.deepEqual([declared.synopsis?.language,declared.synopsis?.languageBasis,declared.synopsis?.source],['ru','explicit','tmdb'],'the synopsis is declared with its verified Russian tag');
 assert.deepEqual([declared.poster?.language,declared.poster?.languageBasis],['ru','explicit'],'the poster carries the tag of the selected image');
 for(const field of ['year','runtime','url','genres'])if(declared[field])assert.equal('language' in declared[field],false,field+': no language is declared for a field that carries none');
 assert.deepEqual([declared.year?.source,declared.year?.anchor,declared.year?.observedAt],['tmdb',{scheme:'tmdb',value:'603'},at(11)],'source, anchor and observation time are declared');
 // a Letterboxd synopsis is declared as ASSUMED English (the owner-approved default); a field with an unknown poster language declares none
 const lbOnly=await world();// TMDB is unavailable (transport): only the Letterboxd observation can fill
 await step(lbOnly,upstream({tm:'transport'}));
 const lbWrote=await step(lbOnly,upstream({tm:'transport'}),at(11));
 const lbDeclared=Object.fromEntries((lbWrote.report.declarations||[]).map(item=>[item.field,item]));
 assert.deepEqual([lbDeclared.synopsis?.source,lbDeclared.synopsis?.language,lbDeclared.synopsis?.languageBasis],['letterboxd','en','assumed'],'Letterboxd synopsis: assumed English, never an explicit tag');
 assert.equal('language' in (lbDeclared.poster||{}),false,'a Letterboxd poster carries no language');
 // the mixed-source blank-field case on the real producer: Russian TMDB wins the synopsis and the poster, Letterboxd keeps the other fields, and the agreement requirement still holds
 const mixed=await world();
 await step(mixed,upstream({}));const mixedWrote=await step(mixed,upstream({}),at(11));
 const md=Object.fromEntries((mixedWrote.report.declarations||[]).map(item=>[item.field,item.source]));
 assert.deepEqual([md.synopsis,md.poster,md.year,md.url],['tmdb','tmdb','letterboxd','letterboxd'],'the selected value and its declaration implement the language rule only for synopsis and poster');
 assert.equal(rows(mixed.file,`SELECT synopsis FROM film_metadata WHERE film_id='${FILM}'`)[0].synopsis,'tm synopsis');
}
// ---- AIR-684: the producer on a RECORDED TMDB response (603, `ru-RU`, captured once under the owner's approval): the whole path from the real response shape to the stored rows and the observer's versions ----
{
 const recorded=JSON.parse(fs.readFileSync('tests/fixtures/tmdb-recorded/603-ru.json','utf8'));
 const w=await world({lid:null,scope:'discovery'});
 const up=upstream({lb:'404',tm:recorded});
 for(let i=0;i<8;i++){const out=await step(w,up,at(10+i));if(['idle','not_admitted'].includes(out.state))break;}
 const st=Object.fromEntries(rows(w.file,"SELECT part||':'||source||':'||slot AS k,status,source_version AS v FROM catalog_enrichment_state WHERE part<>'film'").map(r=>[r.k,r]));
 assert.equal(st['core:tmdb:0'].status,'complete');assert.equal(st['localization:tmdb:0'].status,'complete');
 const m=meta(w.file);
 const ruOverview=recorded.translations.translations.find(entry=>entry.iso_639_1==='ru'&&entry.iso_3166_1==='RU').data.overview.trim();
 assert.deepEqual([m.year,m.runtime,m.synopsis],[1999,136,ruOverview],'the real response filled the blank fields: the tagged Russian synopsis');
 assert.deepEqual(JSON.parse(m.genres_json),['Боевик','Фантастика'],'genres through the id table, in the existing vocabulary');
 assert.ok(m.poster.startsWith('https://image.tmdb.org/t/p/w500/')&&m.poster.endsWith('/2GfsfNLkJo2oOGTS9VZ4cPNM6tu.jpg'),'the stable selector picked the widest Russian poster by path');
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='${FILM}'`)[0].n,recorded.credits.cast.length+2,'the whole recorded cast and both directors');
 assert.equal(st['core:tmdb:0'].v,(await D.tmdbPartVersions(recorded,603)).core,'observer and producer: the same core version from the recorded response');
 assert.equal(st['localization:tmdb:0'].v,(await D.tmdbPartVersions(recorded,603)).localization);
 // the same recorded response observed again: nothing is written, nothing wakes, no epoch change
 assert.deepEqual(await D.emitSourceChanged(w.env,{tmdbId:'603',movie:recorded,at:at(60)}),{state:'unchanged',parts:[]},'an identical complete observation of the recorded response is a no-op');
}
// ---- AIR-684 (review): a verified OTHER-language tag of the last-resort poster, end to end on the real writer ----
{
 const onlyFrench=movie({images:{posters:[{iso_639_1:'fr',file_path:'/p.jpg',width:100}]}});
 const unlisted=movie({images:{posters:[]}});
 // the observation keeps the tag and the digest tells it from the same path without one
 assert.notEqual((await D.tmdbPartVersions(onlyFrench,603)).core,(await D.tmdbPartVersions(unlisted,603)).core,'a verified tag and an unknown language are different observations of the identical path');
 const w=await world({lid:null,scope:'discovery'});
 await step(w,upstream({lb:'404'}));
 sqlite(w.file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=2,updated_at='"+T+"',updated_by='test'");
 const out=await step(w,upstream({lb:'404',tm:onlyFrench}),at(11));
 assert.equal(out.state,'done');
 assert.equal(meta(w.file).poster,'https://image.tmdb.org/t/p/w500/p.jpg','the poster is still filled');
 const poster=rows(w.file,`SELECT source,language,language_basis FROM film_metadata_field WHERE film_id='${FILM}' AND field='poster'`)[0];
 assert.deepEqual(poster,{source:'tmdb',language:'fr',language_basis:'explicit'},'AIR-693 (schema 53): the verified tag is persisted with its value, never invented as ru or en and not lost');
 assert.equal(out.report.languageNotDeclared,undefined,'nothing is left undeclared');
 assert.deepEqual(out.report.declarations.find(item=>item.field==='poster'),{field:'poster',source:'tmdb',anchor:{scheme:'tmdb',value:'603'},observedAt:out.report.declarations.find(item=>item.field==='poster').observedAt,agreedAnchorDigest:null,language:'fr',languageBasis:'explicit'},'the declaration carries the tag through the one typed conversion');
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata_history WHERE film_id='${FILM}'`)[0].n,0,'a fill adds no history');
 assert.equal(core_version_present(w.file),true,'the part still settles with its version');
 function core_version_present(file){return !!rows(file,"SELECT source_version AS v FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].v;}
}

// ---- AIR-633 (PV2, ADR 0214 decisions 5, 7, 10, 12, 13; ADR 0224): replacement planning, per-source completion, source-set reopen, the held language signal and the counts, through the REAL producer step, the real
// AIR-684 observation parser and the real inbox on the real migrated schema. TMDB answers are real JSON; Russian coverage is the tagged `translations` and `images` of the response.
const RU_SYNOPSIS='Русский синопсис';
const trs=(ru,en)=>({translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Матрица',overview:ru??''}},...(en?[{iso_639_1:'en',iso_3166_1:'US',data:{title:'Matrix',overview:en}}]:[])]});
const ruMovie=(over={})=>movie({translations:trs(RU_SYNOPSIS),images:{posters:[{iso_639_1:'ru',file_path:'/ru.jpg',width:600}]},poster_path:'/ru.jpg',...over});
const noRuMovie=(over={})=>movie({translations:trs(''),images:{posters:[]},poster_path:null,...over}); // Russian verified ABSENT: no synopsis, no poster
const RU_POSTER='https://image.tmdb.org/t/p/w500/ru.jpg';
const setMode=(file,mode,revision)=>assert.equal(sqlite(file,`UPDATE film_metadata_provenance_control SET mode='${mode}',revision=${revision},updated_at='${T}',updated_by='test'`).status,0);
const fieldRow=(file,field)=>rows(file,`SELECT tier,source,language,language_basis,agreement FROM film_metadata_field WHERE film_id='${FILM}' AND field='${field}'`)[0]||null;
const coreStatus=file=>rows(file,`SELECT source,status FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' ORDER BY source`).map(r=>r.status);
const upgradeSignals=file=>rows(file,"SELECT subject,source,part,state FROM enrichment_signal WHERE kind='source_changed' AND cause_ref='language_upgrade'");
const hist=file=>rows(file,`SELECT field,reason FROM film_metadata_history WHERE film_id='${FILM}' ORDER BY id`).map(r=>r.field+':'+r.reason);
const reopenCore=file=>assert.equal(sqlite(file,"UPDATE catalog_enrichment_state SET status='due',refresh_epoch=refresh_epoch+1,retry_at=NULL WHERE part='core'").status,0);
// the runnable inbox of the real drainer: a language_upgrade signal is held until the mode is enforce, then consumed by the existing guarded effect (plan epoch, core part only)
const consumeUpgrades=async(w,now)=>{let n=0;for(const signal of await S.runnableSignals(w.env,{now,limit:50}))if(signal.digest&&signal.part==='core'&&signal.source===''){const r=await S.consumeSignal(w.env,{signal,generation:w.generation,leaseId:w.leaseId,now});if(r.consumed)n++;}return n;};
const enforceWorld=async(over={})=>{const w=await world(over);setMode(w.file,'enforce',2);return w;};
const pinSynopsisOrRuntime=async(w,field,when,id)=>{
 const {writeFilmFacts,readFilmSnapshot}=await import('../src/canonical-film-writers.js');
 await writeFilmFacts(w.env,{id:FILM,at:when,requestId:id,expectedRevision:(await readFilmSnapshot(w.env,FILM)).revision,film:{contractVersion:2},metadata:{updatedAt:when,ownerActions:[{action:'lock',field}]},metadataAuthority:{authority:'owner',origin:'owner_route'},requireExisting:true});
};

// the MANDATORY regression: core completes at `off` or `hold` having OBSERVED Russian while a nonblank English value is stored; once enforce permits it the upgrade becomes due and writes Russian with NO new observer signal
for(const middle of ['off','hold']){
 const w=await world();
 await step(w,upstream({tm:noRuMovie()}),at(10)); // the anchor check
 if(middle==='hold'){setMode(w.file,'enforce',2);setMode(w.file,'hold',3);}
 await step(w,upstream({tm:noRuMovie()}),at(11));
 assert.equal(meta(w.file).synopsis,'lb synopsis','Russian is verified absent, so the English (Letterboxd, assumed) synopsis is filled: '+middle);
 assert.equal(meta(w.file).poster,'https://img/lb.jpg');
 reopenCore(w.file); // a verified source change (the observer's causal reopen) brings the part back; Russian now exists
 const observed=await step(w,upstream({tm:ruMovie()}),at(12));
 assert.equal(observed.state,'done');
 assert.equal(meta(w.file).synopsis,'lb synopsis','neither off nor hold replaces a nonblank value: '+middle);
 assert.deepEqual(coreStatus(w.file),['complete','complete'],'core COMPLETES having observed Russian');
 assert.deepEqual(upgradeSignals(w.file).map(r=>[r.subject,r.state]),[[FILM,'pending']],'and ONE deferred inbox signal records the waiting Russian upgrade for the whole core part');
 assert.equal((await S.runnableSignals(w.env,{now:at(13),limit:50})).filter(x=>x.digest).length,0,'the signal is held while the mode is off or hold: no reopen, no scan');
 assert.equal((await step(w,upstream({tm:ruMovie()}),at(13))).state,'idle','a completed part is not fetched again');
 setMode(w.file,'enforce',middle==='hold'?4:2);
 assert.equal(await consumeUpgrades(w,at(14)),1,'once enforce permits it the signal is runnable and consumed by the existing guarded effect');
 assert.deepEqual(coreStatus(w.file),['due','due'],'the core rows are due again (plan epoch raised), with NO new observer signal');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending'")[0].n,0,'nothing else is armed: no extra queue');
 const done=await step(w,upstream({tm:ruMovie()}),at(15));
 assert.equal(done.state,'done');
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'the Russian synopsis replaces the English one: '+middle);
 assert.equal(meta(w.file).poster,RU_POSTER,'and the Russian poster replaces the English-source poster');
 assert.deepEqual(fieldRow(w.file,'synopsis'),{tier:'automatic',source:'tmdb',language:'ru',language_basis:'explicit',agreement:'confirmed'});
 assert.deepEqual(hist(w.file).sort(),['poster:replaced','synopsis:replaced'],'history keeps the replaced values');
 assert.equal(done.report.provenance.replacements,2);
 assert.deepEqual(upgradeSignals(w.file).map(r=>r.state),['consumed']);
 assert.equal((await step(w,upstream({tm:ruMovie()}),at(16))).state,'idle','an equal complete observation is a no-op and wakes nothing');
}
// AIR-811 review: the SAME mandatory regression in UNIVERSAL mode with NO membership and NO scope: the deferred upgrade signal is justified by the universal predicate, held while hold, and consumed after enforce
{
 const file=path.join(root,'w-universal.sqlite');
 fs.copyFileSync(template,file); // the chain head carries the universal objects (0070); universal_enabled defaults off in it
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;`).status,0);
 assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');INSERT INTO film_external_id VALUES ('${FILM}','tmdb','603',1,0,NULL);INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','abc',1,0,NULL);`).status,0);
 const env={DB:d1Standin(file)};
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-universal-aaaaaaaa',now:T});
 const w={file,env,generation,leaseId:lease.leaseId};
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_member')[0].n,0,'memberless: no membership registry row exists');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE enabled=1')[0].n,0,'and no enabled scope');
 const universalStep=(fetchImpl,now)=>PR.processFilm(env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env,universal:true});
 for(const signal of await S.runnableSignals(env,{now:at(1),universal:true}))assert.equal((await S.consumeSignal(env,{signal,generation:w.generation,leaseId:w.leaseId,now:at(1),universal:true})).consumed,true);
 await universalStep(upstream({tm:noRuMovie()}),at(10));
 setMode(file,'enforce',2);setMode(file,'hold',3);
 await universalStep(upstream({tm:noRuMovie()}),at(11));
 reopenCore(file);
 const observed=await universalStep(upstream({tm:ruMovie()}),at(12));
 assert.equal(observed.state,'done');
 assert.deepEqual(upgradeSignals(file).map(r=>[r.subject,r.state]),[[FILM,'pending']],'universal mode, no member: ONE deferred inbox signal records the waiting upgrade');
 assert.equal((await S.runnableSignals(env,{now:at(13),limit:50,universal:true})).filter(x=>x.digest).length,0,'held while the mode is hold');
 setMode(file,'enforce',4);
 let consumed=0;
 for(const signal of await S.runnableSignals(env,{now:at(14),limit:50,universal:true}))if(signal.digest&&signal.part==='core'&&signal.source===''){if((await S.consumeSignal(env,{signal,generation:w.generation,leaseId:w.leaseId,now:at(14),universal:true})).consumed)consumed++;}
 assert.equal(consumed,1,'after enforce the memberless upgrade is runnable and consumed by the existing guarded effect');
 assert.deepEqual(coreStatus(file),['due','due'],'the core rows are due again with no new observer signal');
 const done=await universalStep(upstream({tm:ruMovie()}),at(15));
 assert.equal(done.state,'done');
 assert.equal(meta(file).synopsis,RU_SYNOPSIS,'the Russian synopsis replaces the English one without any membership');
 assert.deepEqual(upgradeSignals(file).map(r=>r.state),['consumed']);
}
for(const scenario of ['unknown_observation','verified_ru','absence']){
 // P3-A: a genuinely unknown legacy value is kept against English or unknown-language observations, and replaced only by a confirmed Russian one; a verified absence preserves it
 const w=await world();
 assert.equal(sqlite(w.file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES ('${FILM}',1,1999,136,'legacy text','https://img/legacy.jpg','https://letterboxd.com/film/the-matrix/','["Sci-Fi"]',0,'{}',NULL,NULL,'${T}')`).status,0);
 setMode(w.file,'enforce',2);
 const tm=scenario==='verified_ru'?ruMovie():noRuMovie();
 await step(w,upstream({tm}),at(10));
 const out=await step(w,upstream({tm}),at(11));
 if(scenario==='verified_ru'){assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'confirmed Russian replaces the unknown-language legacy value');assert.ok(hist(w.file).includes('synopsis:replaced'));}
 else{
  assert.equal(meta(w.file).synopsis,'legacy text','the unattributed legacy synopsis is preserved: '+scenario);assert.equal(meta(w.file).poster,'https://img/legacy.jpg');assert.deepEqual(hist(w.file),[],'no downgrade, no history');
  assert.ok(out.report.provenance.refusals.language_kept>=1,'the English observation was OFFERED and the writer refused and counted it (language_kept): '+JSON.stringify(out.report.provenance));
 }
}
{
 // no downgrade: a stored verified Russian value is never replaced by the English observation; an owner pin is never replaced and its refusal is counted
 const w=await enforceWorld();
 await step(w,upstream({tm:ruMovie()}),at(10));await step(w,upstream({tm:ruMovie()}),at(11));
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'enforce fills a blank synopsis with the Russian value directly (language before provider precedence)');
 assert.equal(fieldRow(w.file,'synopsis').language,'ru');
 reopenCore(w.file);
 const later=await step(w,upstream({tm:noRuMovie()}),at(12));
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'a verified Russian value is not downgraded by the English observation: '+later.state);
 assert.equal(hist(w.file).filter(item=>item.startsWith('synopsis')).length,0);
 await pinSynopsisOrRuntime(w,'synopsis',at(12),'owner-lock-1');
 assert.equal(fieldRow(w.file,'synopsis').tier,'owner');
 const before=rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata_history')[0].n;
 reopenCore(w.file);
 const pinned=await step(w,upstream({tm:ruMovie({translations:trs('Другой русский синопсис')})}),at(13));
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'an owner-pinned field is never replaced by an automatic observation: '+pinned.state);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata_history')[0].n,before,'no history row for a pinned field');
 assert.ok(pinned.report.provenance.refusals.owner_kept>=1,'a refusal-only plan reports the refusal the writer counted');
 assert.ok(!pinned.report.written.includes('synopsis'),'and a refused offer is not "written"');
 assert.deepEqual(coreStatus(w.file),['complete','complete'],'a pin case settles');
 assert.equal((await step(w,upstream({tm:ruMovie()}),at(14))).state,'idle','and becomes idle');
}
{
 // pure planner table (ADR 0214 decision 5, ADR 0224): what the planner OFFERS the writer; the language is the typed observation's (`answer.language`)
 const answers=(lbSyn='lb',tmSyn='tm',tmLang=null)=>({letterboxd:{status:'ok',fields:{synopsis:lbSyn},language:{synopsis:'en'}},tmdb:{status:'ok',fields:{synopsis:tmSyn},language:{synopsis:tmLang}}});
 const plan=(provenance,stored,over={})=>Plan.planReplacements({provenance,applicable:['letterboxd','tmdb'],hasLetterboxdAnchor:true,agreed:true,stored:{synopsis:stored},answers:answers(...(over.args||[])),locked:false,fills:{},...over});
 const enforce=fields=>({mode:'enforce',fields:{synopsis:fields}});
 assert.equal(plan(enforce({name:'confirmed',language:'en'}),'old',{args:['lb','tm','ru']}).offers.synopsis.mode,'replace','ru over confirmed en is offered');
 assert.equal(plan(enforce({name:'confirmed',language:'ru'}),'old',{args:['lb','tm','ru']}).offers.synopsis.mode,'replace','a different Russian observation of a confirmed Russian value is OFFERED: the writer comparator decides, there is no second rank policy in the planner');
 assert.equal(plan(enforce({name:'confirmed',language:null}),'old',{args:['lb','tm']}).offers.synopsis.mode,'replace','a changed confirmed value is offered (owner refresh, changed source version)');
 assert.equal(plan(enforce({name:'unknown',language:null}),'old',{args:['lb','tm']}).offers.synopsis.language,'en','an English or unknown observation is offered too: the writer refuses it as language_kept and COUNTS the refusal');
 assert.equal(plan(enforce({name:'owner',language:'en'}),'old',{args:['lb','tm','ru']}).offers.synopsis.mode,'replace','an owner pin is offered so the writer counts owner_kept');
 assert.equal(plan(enforce({name:'unknown',language:null}),'old',{args:['lb','tm','ru'],agreed:false}).offers.synopsis,undefined,'an unconfirmed observation never replaces a nonblank value');
 assert.equal(plan(enforce({name:'unknown',language:null}),'old',{args:['lb','tm','ru'],locked:true}).offers.synopsis,undefined,'a locked metadata dimension plans nothing');
 assert.equal(plan({mode:'hold',fields:{synopsis:{name:'confirmed',language:'en'}}},'old',{args:['lb','tm','ru']}).pending[0].reason,'language_upgrade','hold records the pending upgrade, and offers nothing different');
 assert.equal(plan({mode:'off',fields:{}},'old',{args:['lb','tm','ru']}).pending[0].field,'synopsis','off records it too');
 assert.equal(plan({mode:'off',fields:{}},'old',{args:['lb','tm']}).pending.length,0,'no Russian observation, nothing pending');
 assert.equal(plan(enforce({name:'unknown',language:null}),'tm',{args:['lb','tm','ru']}).offers.synopsis.mode,'adopt','an equal Russian value is an adoption of its language evidence');
 const gone={letterboxd:{status:'ok',fields:{synopsis:null},language:{synopsis:null},coverage:{synopsis:'absent'}},tmdb:{status:'ok',fields:{synopsis:null},language:{synopsis:null},coverage:{synopsis:'absent'}}};
 const absentPlan=fields=>Plan.planReplacements({provenance:enforce(fields),applicable:['letterboxd','tmdb'],hasLetterboxdAnchor:true,agreed:true,stored:{synopsis:'old'},answers:gone,locked:false,fills:{}});
 assert.deepEqual(absentPlan({name:'superseded',language:null,source:'letterboxd'}).supersededKept,['synopsis'],'a superseded value with no observation is listed as superseded_kept');
 assert.equal(absentPlan({name:'confirmed',language:null,source:'tmdb'}).offers.synopsis.mode,'absent','the source that attributed the value and verifiably has none declares its absence (the writer counts source_absent and keeps the value)');
 assert.equal(absentPlan({name:'confirmed',language:null,source:null}).offers.synopsis,undefined,'an unattributed value is not declared absent');
 // an ABSENCE is only an explicit typed observation: a settled but unfetched source (the scheduling placeholder), a pending, unresolved or failed source is neither a value nor an absence
 const withTmdb=tmdb=>Plan.planReplacements({provenance:enforce({name:'confirmed',language:'ru',source:'tmdb'}),applicable:['letterboxd','tmdb'],hasLetterboxdAnchor:true,agreed:true,stored:{synopsis:'old'},answers:{letterboxd:gone.letterboxd,tmdb},locked:false,fills:{}});
 assert.equal(withTmdb({status:'ok',fields:{}}).offers.synopsis,undefined,'an unfetched settled source (placeholder without coverage) declares no absence');
 assert.equal(withTmdb({status:'transport'}).offers.synopsis,undefined,'a transport-unavailable source declares no absence');
 assert.equal(withTmdb({status:'ok',fields:{synopsis:null},coverage:{synopsis:'unreadable'}}).offers.synopsis,undefined,'unreadable coverage is no absence');
 assert.equal(withTmdb({status:'ok',fields:{synopsis:null},coverage:{synopsis:'ambiguous'}}).offers.synopsis,undefined,'ambiguous coverage is no absence');
 assert.equal(withTmdb({status:'ok',fields:{synopsis:null},coverage:{synopsis:'absent'}}).offers.synopsis.mode,'absent','and an explicit verified absence is');
 const stale=tmdb=>Plan.planReplacements({provenance:enforce({name:'superseded',language:null,source:'letterboxd'}),applicable:['letterboxd','tmdb'],hasLetterboxdAnchor:true,agreed:true,stored:{synopsis:'old'},answers:{letterboxd:gone.letterboxd,tmdb},locked:false,fills:{}});
 assert.deepEqual(stale({status:'ok',fields:{}}).supersededKept,[],'superseded_kept is listed only after EVERY applicable source settled as a verified absence under the new anchors');
 assert.deepEqual(stale({status:'ok',fields:{synopsis:null},coverage:{synopsis:'absent'}}).supersededKept,['synopsis']);
}
{
 // a changed confirmed value (owner refresh or a changed source version) reaches the comparator; an equal one is a no-op; a lower-ranked source cannot replace
 const w=await enforceWorld();
 const base=()=>upstream({lb:lbPage({runtime:136}),tm:movie()});
 await step(w,base(),at(10));await step(w,base(),at(11));
 assert.equal(meta(w.file).runtime,136);
 assert.deepEqual(coreStatus(w.file),['complete','complete']);
 reopenCore(w.file);
 const same=await step(w,upstream({lb:lbPage({runtime:136}),tm:movie({runtime:90})}),at(12));
 assert.equal(meta(w.file).runtime,136,'an equal observation changes nothing and a lower-ranked source (tmdb 90) never replaces the confirmed Letterboxd value');
 assert.deepEqual(hist(w.file),[],'no history for an equal or refused observation');
 assert.deepEqual(coreStatus(w.file),['complete','complete'],'and the settled observation completes the parts: they do not stay due');
 assert.equal((await step(w,base(),at(13))).state,'idle','a successful no-change observation becomes idle');
 reopenCore(w.file);
 const changed=await step(w,upstream({lb:lbPage({runtime:140}),tm:movie()}),at(14));
 assert.equal(meta(w.file).runtime,140,'a changed confirmed Letterboxd value replaces the older confirmed one (same source, newer observation)');
 assert.deepEqual(hist(w.file),['runtime:replaced']);
 assert.ok(changed.report.provenance.replacements>=1&&changed.report.provenance.offered>=1,'attempted (offered) and committed (replacements) are distinct counts');
 assert.ok(changed.report.written.includes('runtime')&&!changed.report.written.includes('year'),'`written` names only what actually changed');
 assert.ok(same.report.provenance.offered>=1&&(same.report.provenance.replacements||0)===0,'an offered-but-equal observation commits nothing');
}
{
 // ru -> ru: a corrected Russian synopsis of the same source and confidence replaces the older one
 const w=await enforceWorld();
 await step(w,upstream({tm:ruMovie({translations:trs('Русский один')})}),at(10));await step(w,upstream({tm:ruMovie({translations:trs('Русский один')})}),at(11));
 assert.equal(meta(w.file).synopsis,'Русский один');
 reopenCore(w.file);
 await step(w,upstream({tm:ruMovie({translations:trs('Русский два')})}),at(12));
 assert.equal(meta(w.file).synopsis,'Русский два','a corrected Russian value of the same language replaces the older one');
 assert.ok(hist(w.file).includes('synopsis:replaced'));
}
{
 // ADR 0214 worked example 1: a 72 h fallback fills runtime 112 (unconfirmed); the earlier source recovers later and confirms 110 WITHOUT a manual reset
 const w=await enforceWorld();
 const down=upstream({lb:'transport',tm:movie({runtime:112})});
 await step(w,down,at(10));
 await step(w,down,at(11));
 assert.equal(meta(w.file),null,'inside the 72 h window nothing is filled: the earlier source is only pending');
 const later=at(11+73*3600);
 w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-fallback-aaaaaaaa',now:later})).leaseId; // the 5 minute lease of the first steps has expired by then
 await step(w,down,later);
 assert.equal(meta(w.file).runtime,112,'after 72 h of transport only, the next source fills through its own anchor');
 assert.equal(fieldRow(w.file,'runtime').agreement,'unconfirmed');
 const st=rows(w.file,"SELECT source,status,retry_at,pending_since FROM catalog_enrichment_state WHERE part='core' ORDER BY source");
 assert.deepEqual(st.map(r=>[r.source,r.status]),[['letterboxd','due'],['tmdb','complete']],'only the source that was observed settles; the Letterboxd core recovery stays durably runnable');
 assert.ok(st[0].retry_at&&st[0].pending_since,'with its retry and pending_since preserved');
 const recover=at(11+74*3600);
 w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-recover-aaaaaaaa',now:recover})).leaseId;
 await step(w,upstream({lb:lbPage({runtime:110}),tm:movie({runtime:112})}),recover);
 assert.equal(meta(w.file).runtime,110,'the recovered Letterboxd answer confirms 110 and replaces the unconfirmed 112');
 assert.equal(hist(w.file).filter(item=>item==='runtime:replaced').length,1);
 assert.equal(fieldRow(w.file,'runtime').agreement,'confirmed');
 assert.deepEqual(coreStatus(w.file),['complete','complete']);
}
{
 // a mixed response: Letterboxd answers, TMDB is transport-unavailable. Only the answered source settles; the other keeps its retry
 const w=await enforceWorld();
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 reopenCore(w.file);
 await step(w,upstream({tm:'transport'}),at(12));
 const st=rows(w.file,"SELECT source,status,retry_at FROM catalog_enrichment_state WHERE part='core' ORDER BY source");
 assert.deepEqual(st.map(r=>[r.source,r.status]),[['letterboxd','complete'],['tmdb','due']],'the answered source settles, the transport-unavailable one stays due');
 assert.ok(st[1].retry_at,'with its backoff');
}
{
 // the source set changes (a source removed, then added again): the surviving core part reopens through the existing anchor-check plan epoch, and ONLY core (credits and localization stay settled)
 const w=await enforceWorld();
 const up=upstream({});
 await step(w,up,at(10));await step(w,up,at(11));
 const settledBefore=rows(w.file,"SELECT part||':'||source AS k,status FROM catalog_enrichment_state WHERE part IN ('credits','localization') AND source='letterboxd' ORDER BY k");
 assert.deepEqual(coreStatus(w.file),['complete','complete']);
 sqlite(w.file,"DELETE FROM film_external_id WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 assert.equal((await step(w,up,at(12))).state,'replan');
 const afterRemove=rows(w.file,"SELECT source,status FROM catalog_enrichment_state WHERE part='core' ORDER BY source").map(r=>r.source+':'+r.status);
 assert.ok(afterRemove.includes('letterboxd:due'),'the surviving Letterboxd core part is due again after the source was removed: '+afterRemove);
 assert.equal((await step(w,up,at(13))).state,'done');
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='letterboxd'")[0].status,'complete','and re-confirmed under the new anchors');
 assert.deepEqual(rows(w.file,"SELECT part||':'||source AS k,status FROM catalog_enrichment_state WHERE part IN ('credits','localization') AND source='letterboxd' ORDER BY k"),settledBefore,'independent settled parts of the surviving source are untouched');
 sqlite(w.file,"INSERT INTO film_external_id VALUES ('"+FILM+"','tmdb','603',1,0,NULL)");
 assert.equal((await step(w,up,at(14))).state,'replan');
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='letterboxd'")[0].status,'due','adding a source reopens the surviving core part too');
}
{
 // an identity correction whose answer lacks the value: the old value is retained, listed (superseded_kept) and counted
 const w=await enforceWorld({lid:null});
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 assert.equal(meta(w.file).runtime,136);
 sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 assert.equal((await step(w,upstream({tm:movie({id:604,runtime:null})}),at(12))).state,'replan');
 const corrected=await step(w,upstream({tm:movie({id:604,runtime:null,release_date:'1987-01-01'})}),at(13));
 assert.equal(meta(w.file).runtime,136,'no confirmed runtime under the new identity: the old value stays');
 assert.equal(meta(w.file).year,1987,'a value the new identity does confirm replaces the superseded one');
 assert.ok(corrected.report.provenance.superseded_kept>=1,'the retained superseded value is counted');
 assert.ok(filmJson(w.file).supersededKept?.includes('runtime'),'and listed for the owner');
}
{
 // refusal-only and absence outcomes: an owner pin is refused and counted; a verified absence of the attributing source is counted as source_absent and never clears
 const w=await enforceWorld();
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 assert.equal(fieldRow(w.file,'synopsis').source,'tmdb','the verified Russian synopsis is attributed to tmdb');
 reopenCore(w.file);
 const absent=await step(w,upstream({lb:lbPage({synopsis:''}),tm:noRuMovie()}),at(12));
 assert.equal(meta(w.file).synopsis,'tm synopsis','a verified absence never clears a stored value');
 assert.ok(absent.report.provenance.source_absent>=1,'the writer counted the verified absence: '+JSON.stringify(absent.report.provenance));
 await pinSynopsisOrRuntime(w,'runtime',at(13),'owner-lock-2');
 reopenCore(w.file);
 const pinned=await step(w,upstream({lb:lbPage({runtime:150}),tm:movie()}),at(14));
 assert.equal(meta(w.file).runtime,136,'the owner pin keeps its value');
 assert.ok(pinned.report.provenance.refusals.owner_kept>=1,'a refusal-only plan reports its refusals (the writer counted owner_kept)');
 assert.ok(!pinned.report.written.includes('runtime'),'and a refused offer is not "written"');
}
{
 // the held language signal: not runnable before enforce, held by a disabled scope and by a redirect, read through the existing indexed inbox index (no scan of the state table)
 const w=await world();
 await step(w,upstream({tm:noRuMovie()}),at(10));await step(w,upstream({tm:noRuMovie()}),at(11));
 reopenCore(w.file);
 await step(w,upstream({tm:ruMovie()}),at(12));
 assert.equal(upgradeSignals(w.file).length,1);
 assert.equal((await S.runnableSignals(w.env,{now:at(13),limit:50})).length,0,'not runnable at off');
 setMode(w.file,'enforce',2);
 sqlite(w.file,"UPDATE catalog_enrichment_scope SET enabled=0");
 assert.equal((await S.runnableSignals(w.env,{now:at(14),limit:50})).length,0,'held while the scope is disabled: the evidence is kept pending');
 assert.deepEqual(upgradeSignals(w.file).map(r=>r.state),['pending']);
 sqlite(w.file,"UPDATE catalog_enrichment_scope SET enabled=1");
 assert.equal((await S.runnableSignals(w.env,{now:at(15),limit:50})).length,1,'runnable once enforce and an enabled scope allow it');
 assert.equal(sqlite(w.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:other',2,NULL,'O','"+T+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FILM+"','film:other','"+T+"')").status,0);
 assert.equal((await S.runnableSignals(w.env,{now:at(16),limit:50})).length,0,'a redirected Film is not runnable');
 const plan=String(sqlite(w.file,"EXPLAIN QUERY PLAN SELECT s.kind FROM enrichment_signal s WHERE s.kind<>'admitted' AND s.state='pending' AND s.acked_version<s.version AND (s.retry_at IS NULL OR s.retry_at<='x') AND (s.cause_ref IS NOT 'language_upgrade' OR 1=1) ORDER BY s.armed_at LIMIT 50").stdout);
 assert.match(plan,/enrichment_signal_by_state/,'the inbox read uses its (state, armed_at) index: '+plan);
 assert.doesNotMatch(plan,/SCAN catalog_enrichment_state/,'and never scans the Film state table');
}


// ---- AIR-633 second review round: the held signal is fenced at emission, effect and ack; absence is only a typed observation; supersededKept has a lifecycle; the source-set change is causal ----
{
 // emission fence: a plan whose fence moved between the read and the publication publishes NOTHING and does not settle the part (here: the mode left `off` during the fetch; the plan epoch moved during the fetch)
 const racing=async(w,mutation)=>{const up=upstream({tm:ruMovie()});const impl=async(url,init)=>{if(String(url).startsWith('https://api.themoviedb.org/'))mutation(w);return up(url,init);};impl.calls=up.calls;return impl;};
 for(const race of ['mode','plan_epoch']){
  const w=await world();
  await step(w,upstream({tm:noRuMovie()}),at(10));await step(w,upstream({tm:noRuMovie()}),at(11));
  reopenCore(w.file);
  const mutation=race==='mode'?file=>setMode(file,'enforce',2):file=>assert.equal(sqlite(file,"UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1 WHERE part='film' AND source='*'").status,0);
  const out=await step(w,await racing(w,()=>mutation(w.file)),at(12));
  assert.equal(upgradeSignals(w.file).length,0,'nothing is published by a plan whose fence moved: '+race+' '+out.state);
  assert.ok(coreStatus(w.file).every(status=>status==='due'),'and the part is NOT settled by an observation whose publication did not hold: '+race);
 }
 // after the mode race the next plan runs under enforce and writes the Russian value directly
 const w2=await world();
 await step(w2,upstream({tm:noRuMovie()}),at(10));await step(w2,upstream({tm:noRuMovie()}),at(11));
 reopenCore(w2.file);
 setMode(w2.file,'enforce',2);
 await step(w2,upstream({tm:ruMovie()}),at(12));
 assert.equal(meta(w2.file).synopsis,RU_SYNOPSIS);
}
{
 // effect and ack fence: a signal SELECTED under enforce and consumed after a switch to hold does nothing and stays pending; enforce again consumes it (enforce -> hold -> enforce)
 const w=await world();
 await step(w,upstream({tm:noRuMovie()}),at(10));await step(w,upstream({tm:noRuMovie()}),at(11));
 reopenCore(w.file);
 await step(w,upstream({tm:ruMovie()}),at(12));
 assert.equal(upgradeSignals(w.file).length,1);
 setMode(w.file,'enforce',2);
 const [selected]=await S.runnableSignals(w.env,{now:at(13),limit:50});
 assert.equal(selected.cause,'language_upgrade');
 setMode(w.file,'hold',3);
 assert.equal((await S.consumeSignal(w.env,{signal:selected,generation:w.generation,leaseId:w.leaseId,now:at(14)})).consumed,false,'consumption under hold changes nothing');
 assert.deepEqual(upgradeSignals(w.file).map(r=>r.state),['pending'],'and the acknowledgement did not settle it');
 assert.deepEqual(coreStatus(w.file),['complete','complete'],'the part was not reopened');
 // the same Russian value observed under hold does not lose the upgrade
 reopenCore(w.file);
 await step(w,upstream({tm:ruMovie()}),at(15));
 assert.equal(upgradeSignals(w.file).length,1);
 setMode(w.file,'enforce',4);
 assert.equal(await consumeUpgrades(w,at(16)),1,'back in enforce the upgrade is still there and is consumed');
 await step(w,upstream({tm:ruMovie()}),at(17));
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'and written');
}
{
 // the actual reader pages through a cohort larger than one page: every held signal is read once, in order, bounded by the limit, and nothing is skipped
 const w=await world();
 setMode(w.file,'enforce',2);
 const insert=`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<55)
  INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) SELECT 'film:tmdb:'||(9000+i),2,NULL,'P'||i,'${T}' FROM n;
  INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) SELECT id,'rated','${T}','k'||id FROM film WHERE id LIKE 'film:tmdb:9%';
  INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts) SELECT 'source_changed',id,'','core',1,0,'pending','${'b'.repeat(64)}','language_upgrade',substr('${T}',1,20)||printf('%03d',abs(random())%1000)||'Z',0 FROM film WHERE id LIKE 'film:tmdb:9%';`;
 assert.equal(sqlite(w.file,insert).status,0);
 const seen=new Set();let pages=0;
 for(;;){
  const page=(await S.runnableSignals(w.env,{now:at(20),limit:20})).filter(x=>x.cause==='language_upgrade');
  if(!page.length)break;
  assert.ok(page.length<=20,'a page is bounded by its limit');
  for(const signal of page){assert.equal(seen.has(signal.subject),false,'a signal is never read twice after its acknowledgement');seen.add(signal.subject);assert.equal((await S.consumeSignal(w.env,{signal,generation:w.generation,leaseId:w.leaseId,now:at(21)})).consumed,true);}
  pages++;
 }
 assert.deepEqual([seen.size,pages],[55,3],'the whole cohort is read and consumed across pages (20, 20, 15)');
}
{
 // an absence is only a typed observation: the attributing source (tmdb) is NOT asked while only Letterboxd core is refreshed, so Letterboxd's own absent synopsis is no `source_absent` of tmdb
 const w=await enforceWorld();
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 assert.equal(fieldRow(w.file,'synopsis').source,'tmdb');
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',refresh_epoch=refresh_epoch+1 WHERE part='core' AND source='letterboxd'").status,0);
 const up=upstream({lb:lbPage({synopsis:''}),tm:movie()});
 const out=await step(w,up,at(12));
 assert.ok(!up.calls.some(url=>url.startsWith('https://api.themoviedb.org/')),'TMDB was not asked');
 assert.equal(out.report.provenance.source_absent||0,0,'an unobserved source is not an absence: '+JSON.stringify(out.report.provenance));
 assert.equal(meta(w.file).synopsis,'tm synopsis');
}
{
 // supersededKept lifecycle: listed after an identity correction whose answer lacks the value, readable by the owner API, and CLEARED when a later observation reconfirms or replaces the value
 const w=await enforceWorld({lid:null});
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 await step(w,upstream({tm:movie({id:604,runtime:null})}),at(12));
 await step(w,upstream({tm:movie({id:604,runtime:null})}),at(13));
 assert.deepEqual(filmJson(w.file).supersededKept,['runtime'],'listed once the source settled as a verified absence under the new anchors');
 reopenCore(w.file);
 await step(w,upstream({tm:movie({id:604,runtime:120})}),at(14));
 assert.equal(meta(w.file).runtime,120,'the new identity confirms a runtime: it replaces the superseded value');
 assert.equal(filmJson(w.file).supersededKept,undefined,'and the owner-review list is cleared');
}
{
 // the source-set change is CAUSAL: remove and re-add a TMDB claim through the real inbox (anchor_changed), then fetch the re-added source; the new digest and attribution are checked and independent settled parts stay settled
 const w=await enforceWorld();
 const up=upstream({});
 await step(w,up,at(10));await step(w,up,at(11));
 const {readFilmSnapshot}=await import('../src/canonical-film-writers.js');
 const credits0=rows(w.file,"SELECT part,source,status FROM catalog_enrichment_state WHERE part IN ('credits','localization') ORDER BY part,source");
 const change=async(statementSql,when)=>{
  sqlite(w.file,statementSql);
  const [sql,params]=S.emitStatement({kind:'anchor_changed',subject:FILM,at:when});
  assert.equal(sqlite(w.file,sql.replace(/\?/g,()=>{const v=params.shift();return v===null?'NULL':"'"+String(v).replace(/'/g,"''")+"'";})).status,0);
  const signals=(await S.runnableSignals(w.env,{now:when,limit:50})).filter(x=>x.kind==='anchor_changed');
  assert.equal(signals.length,1,'the real anchor_changed signal is runnable');
  assert.equal((await S.consumeSignal(w.env,{signal:signals[0],generation:w.generation,leaseId:w.leaseId,now:when})).consumed,true);
 };
 await change("DELETE FROM film_external_id WHERE film_id='"+FILM+"' AND scheme='tmdb'",at(12));
 await step(w,up,at(13));await step(w,up,at(14));
 const digestAfterRemove=(await readFilmSnapshot(w.env,FILM)).provenance.anchors.digest;
 assert.equal(fieldRow(w.file,'year').source,'letterboxd');
 assert.equal(rows(w.file,"SELECT anchor_digest FROM film_metadata_field WHERE film_id='"+FILM+"' AND field='year'")[0].anchor_digest,digestAfterRemove,'the surviving values are re-confirmed under the NEW anchor set');
 await change("INSERT INTO film_external_id VALUES ('"+FILM+"','tmdb','603',1,0,NULL)",at(15));
 const before=up.calls.length;
 await step(w,up,at(16));await step(w,up,at(17));
 assert.ok(up.calls.slice(before).some(url=>url.startsWith('https://api.themoviedb.org/')),'the re-added source is fetched');
 const tmdbCore=rows(w.file,"SELECT status,source_version FROM catalog_enrichment_state WHERE film_id='"+FILM+"' AND part='core' AND source='tmdb'")[0];
 assert.equal(tmdbCore.status,'complete');assert.ok(tmdbCore.source_version,'the newly applicable core has its own comparable version');
 const digestAfterAdd=(await readFilmSnapshot(w.env,FILM)).provenance.anchors.digest;
 assert.equal(rows(w.file,"SELECT anchor_digest FROM film_metadata_field WHERE film_id='"+FILM+"' AND field='year'")[0].anchor_digest,digestAfterAdd,'attribution follows the new anchor set');
 assert.deepEqual(rows(w.file,"SELECT part,source,status FROM catalog_enrichment_state WHERE part IN ('credits','localization') AND source='letterboxd' ORDER BY part,source"),credits0.filter(r=>r.source==='letterboxd'),'independently settled applicable credits and localization are untouched');
}


{
 // ADR 0214 decision 12: in enforce `storedDiffers` is derived from what the writer actually REFUSED, never from a pre-comparator comparison: a successful replacement is not presented as a refusal
 const w=await enforceWorld();
 await step(w,upstream({lb:lbPage({runtime:136}),tm:movie()}),at(10));await step(w,upstream({lb:lbPage({runtime:136}),tm:movie()}),at(11));
 reopenCore(w.file);
 await step(w,upstream({lb:lbPage({runtime:140}),tm:movie({runtime:100})}),at(12));
 assert.equal(meta(w.file).runtime,140,'the newer confirmed Letterboxd value replaced the stored one');
 assert.deepEqual(filmJson(w.file).storedDiffers??[],[],'a successful replacement is not a refusal; the planner-side difference (tmdb 100) was never offered to the writer either');
 // the same facts under hold keep the legacy planner list
 const h=await world();
 await step(h,upstream({lb:lbPage({runtime:136}),tm:movie()}),at(10));
 setMode(h.file,'enforce',2);setMode(h.file,'hold',3);
 await step(h,upstream({lb:lbPage({runtime:136}),tm:movie()}),at(11));
 reopenCore(h.file);
 await step(h,upstream({lb:lbPage({runtime:136}),tm:movie({runtime:100})}),at(12));
 assert.ok((filmJson(h.file).storedDiffers||[]).some(item=>item.field==='runtime'),'off and hold keep the planner list of differences');
}


// ---- AIR-633 third review ----
const fresh=async(w,when,name)=>{w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-'+name+'-aaaaaaaa',now:when})).leaseId;};
{
 // P1-A: a mode change DURING an enforce fetch (enforce -> hold -> enforce) cannot settle the part with a stale policy and cannot lose the deferred upgrade; a consumed signal and a refusal-only no-op included
 const w=await world();
 await step(w,upstream({tm:noRuMovie()}),at(10));await step(w,upstream({tm:noRuMovie()}),at(11));
 reopenCore(w.file);
 await step(w,upstream({tm:ruMovie()}),at(12)); // off: the Russian value is observed, English stays, ONE deferred signal
 assert.equal(upgradeSignals(w.file).length,1);
 setMode(w.file,'enforce',2);
 assert.equal(await consumeUpgrades(w,at(13)),1,'the deferred signal is consumed in enforce');
 assert.deepEqual(coreStatus(w.file),['due','due']);
 const up=upstream({tm:ruMovie()});
 const racing=async(url,init)=>{if(String(url).startsWith('https://api.themoviedb.org/'))setMode(w.file,'hold',3);return up(url,init);};
 racing.calls=up.calls;
 const out=await step(w,racing,at(14)); // the plan was read in enforce; the control moves to hold while the Russian response is in flight
 assert.equal(meta(w.file).synopsis,'lb synopsis','hold never replaces the English value');
 assert.deepEqual(coreStatus(w.file),['due','due'],'and the core part is NOT settled with the stale enforce policy: '+out.state);
 assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE part='core' AND source_version IS NOT NULL AND status='complete'")[0].n===0,'no Russian source version was recorded');
 await step(w,upstream({tm:ruMovie()}),at(15)); // replanned under hold: the upgrade is pending again and recorded
 assert.deepEqual(coreStatus(w.file),['complete','complete']);
 assert.deepEqual(upgradeSignals(w.file).map(r=>r.state),['pending'],'the deferred signal is re-armed under the new mode era');
 setMode(w.file,'enforce',4);
 assert.equal(await consumeUpgrades(w,at(16)),1,'back in enforce the upgrade is runnable again, with no new observer signal');
 await step(w,upstream({tm:ruMovie()}),at(17));
 assert.equal(meta(w.file).synopsis,RU_SYNOPSIS,'and the Russian value is written');
}
{
 // P1-B: verified absences compose across independent source retries; the finding is preserved until genuinely resolved
 const w=await enforceWorld();
 const both=()=>upstream({tm:movie()});
 await step(w,both(),at(10));await step(w,both(),at(11));
 assert.equal(meta(w.file).runtime,136);
 sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 assert.equal((await step(w,upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:'transport'}),at(12))).state,'replan');
 // Letterboxd agrees under the new identity and verifiably lacks a runtime; TMDB is transport-unavailable
 await step(w,upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:'transport'}),at(13));
 let st=rows(w.file,"SELECT source,status FROM catalog_enrichment_state WHERE part='core' ORDER BY source").map(r=>r.source+':'+r.status);
 assert.deepEqual(st,['letterboxd:complete','tmdb:due'],'Letterboxd settles independently, TMDB stays due');
 assert.equal(filmJson(w.file).supersededKept,undefined,'one source pending: nothing is listed yet (the old value is not yet settled as kept)');
 // TMDB recovers LATER and also verifiably lacks the runtime; Letterboxd is NOT fetched again
 const later=at(13+3600);await fresh(w,later,'stagger');
 const up=upstream({tm:movie({id:604,runtime:null})});
 const recovered=await step(w,up,later);
 assert.equal(recovered.report.provenance.source_absent||0,0,'a RETAINED absence is evidence for composition, not a new upstream observation: it is not counted as a fresh source_absent');
 assert.ok(!up.calls.some(url=>url.includes('letterboxd.com')||url.includes('boxd.it')),'the independently settled Letterboxd source is not fetched again');
 assert.deepEqual(rows(w.file,"SELECT source,status FROM catalog_enrichment_state WHERE part='core' ORDER BY source").map(r=>r.source+':'+r.status),['letterboxd:complete','tmdb:complete'],'both core rows complete');
 assert.equal(meta(w.file).runtime,136,'the old runtime stays');
 assert.deepEqual(filmJson(w.file).supersededKept,['runtime'],'and is listed once both sources settled as verified absences, composed across the retries');
 // a partial refresh that does not resolve the field never erases the finding
 sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',refresh_epoch=refresh_epoch+1,retry_at=NULL WHERE part='core' AND source='tmdb'");
 const t2=at(13+7200);await fresh(w,t2,'partial');
 await step(w,upstream({tm:'transport'}),t2);
 assert.deepEqual(filmJson(w.file).supersededKept,['runtime'],'a pending source does not clear an established finding');
 // genuine resolution: the new identity confirms a runtime, which replaces the superseded value and clears the list
 const t3=at(13+3*3600);await fresh(w,t3,'resolve');
 sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='core'");
 await step(w,upstream({tm:movie({id:604,runtime:120})}),t3);
 assert.equal(meta(w.file).runtime,120);
 assert.equal(filmJson(w.file).supersededKept,undefined,'resolved: the list is cleared');
}


// ---- AIR-633 fourth review: the core completions and the owner projection are ONE guarded publication ----
{
 const staggered=async()=>{
  const w=await enforceWorld();
  const both=()=>upstream({tm:movie()});
  await step(w,both(),at(10));await step(w,both(),at(11));
  sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");
  await step(w,upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:'transport'}),at(12));
  await step(w,upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:'transport'}),at(13));
  return w;
 };
 const failing={on:false,hits:0};
 const injected=w=>({...w,env:{DB:d1Standin(w.file,{onBatch:async statements=>{if(failing.on&&statements.some(item=>String(item.text).includes('supersededKept'))){failing.hits++;throw new Error('D1_ERROR: injected failure at the final state publication');}}})}});
 // (1) a failure at the final publication (last core + Film list): both persist or neither; the pending core stays retryable and a successful replan exposes the list
 const w=await staggered();
 const t1=at(13+3600);await fresh(w,t1,'inject');
 failing.on=true;
 await assert.rejects(()=>step(injected(w),upstream({tm:movie({id:604,runtime:null})}),t1),/injected failure/);
 failing.on=false;
 assert.ok(failing.hits>=1,'the injected failure hit the final publication');
 assert.deepEqual(rows(w.file,"SELECT source,status FROM catalog_enrichment_state WHERE part='core' ORDER BY source").map(r=>r.source+':'+r.status),['letterboxd:complete','tmdb:due'],'the last core row did NOT commit without its Film list: it stays due and retryable');
 assert.equal(filmJson(w.file).supersededKept,undefined);
 const t2=at(13+7200);await fresh(w,t2,'retry');
 sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='core'");
 await step(w,upstream({tm:movie({id:604,runtime:null})}),t2);
 assert.deepEqual(rows(w.file,"SELECT source,status FROM catalog_enrichment_state WHERE part='core' ORDER BY source").map(r=>r.source+':'+r.status),['letterboxd:complete','tmdb:complete']);
 assert.deepEqual(filmJson(w.file).supersededKept,['runtime'],'the successful replan exposes the list once the core is settled');
 // (2) a refused observation or a stale no-op never clears the established finding, and a control move before the publication publishes nothing: enforce -> hold during the TMDB fetch
 reopenCore(w.file);
 const t3=at(13+3*3600);await fresh(w,t3,'race');
 const up=upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:movie({id:604,runtime:120})});
 const racing=async(url,init)=>{if(String(url).startsWith('https://api.themoviedb.org/'))setMode(w.file,'hold',3);return up(url,init);};
 racing.calls=up.calls;
 await step(w,racing,t3);
 assert.equal(meta(w.file).runtime,136,'hold refuses the replacement (a stale no-op): the stored runtime is unchanged');
 assert.deepEqual(filmJson(w.file).supersededKept,['runtime'],'the established finding is NOT cleared by a planned offer that was refused');
 assert.ok(coreStatus(w.file).includes('due'),'and the part is not settled with the stale policy');
 // (3) back in enforce the same observation really resolves it, and the list is cleared by the actual replacement
 setMode(w.file,'enforce',4);
 const t4=at(13+4*3600);await fresh(w,t4,'resolve2');
 sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part='core'");
 await step(w,upstream({lb:lbPage({tmdb:['604'],runtime:null}),tm:movie({id:604,runtime:120})}),t4);
 assert.equal(meta(w.file).runtime,120);
 assert.equal(filmJson(w.file).supersededKept,undefined,'cleared by the actual replacement');
 // (4) an anchor change invalidates a finding that belongs to the old anchor set instead of carrying it as current
 const v=await staggered();
 const tv=at(13+3600);await fresh(v,tv,'v1');
 await step(v,upstream({tm:movie({id:604,runtime:null})}),tv);
 assert.deepEqual(filmJson(v.file).supersededKept,['runtime']);
 sqlite(v.file,"DELETE FROM film_external_id WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 const tv2=at(13+7200);await fresh(v,tv2,'v2');
 assert.equal((await step(v,upstream({}),tv2)).state,'replan');
 assert.equal(filmJson(v.file).supersededKept,undefined,'the old-anchor finding is invalidated by the anchor change');
}


{
 // a REFUSED observation (a language downgrade) never clears an established finding, with the publication itself succeeding
 const w=await enforceWorld();
 await step(w,upstream({tm:movie()}),at(10));await step(w,upstream({tm:movie()}),at(11));
 assert.equal(fieldRow(w.file,'synopsis').language,'ru');
 sqlite(w.file,"UPDATE film_external_id SET value='604' WHERE film_id='"+FILM+"' AND scheme='tmdb'");
 const lb=lbPage({tmdb:['604'],synopsis:''});
 await step(w,upstream({lb,tm:movie({id:604,translations:trs('')})}),at(12));
 await step(w,upstream({lb,tm:movie({id:604,translations:trs('')})}),at(13));
 assert.ok((filmJson(w.file).supersededKept||[]).includes('synopsis'),'the superseded Russian synopsis is listed once both sources verifiably lack one under the new anchors: '+JSON.stringify(filmJson(w.file).supersededKept));
 reopenCore(w.file);
 const refused=await step(w,upstream({lb,tm:movie({id:604,translations:trs('','An English overview')})}),at(14));
 assert.ok(refused.report.provenance.refusals.language_kept>=1,'the English observation of a stored verified Russian value was offered and refused: '+JSON.stringify(refused.report.provenance));
 assert.equal(meta(w.file).synopsis,'tm synopsis','the refused downgrade changed nothing');
 assert.ok((filmJson(w.file).supersededKept||[]).includes('synopsis'),'and it does NOT clear the established finding: only an actual replacement or adoption does');
}

// ---- AIR-933 G2: confirmed original_title from the identity-checked TMDB core observation through receipted writeFilmFacts ----
{
 const titleOf=file=>rows(file,`SELECT original_title FROM film WHERE id='${FILM}'`)[0]?.original_title??null;
 const titleSourceOf=file=>{const raw=rows(file,`SELECT provenance_json AS p FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity'`)[0]?.p;if(!raw)return null;try{return JSON.parse(raw)?.titleSource??null;}catch{return 'unreadable';};};
 const locValues=file=>loc(file).map(r=>r.source+':'+r.value);
 const fetchCount=up=>up.calls.filter(url=>url.startsWith('https://api.themoviedb.org/')).length;
 // new Film / blank overwrite of the seeded admission title: TMDB original_title wins, display localization unchanged, one TMDB fetch
 {
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);const before=fetchCount(up);
  const done=await step(w,up,at(11));
  assert.equal(done.state,'done');
  assert.equal(fetchCount(up),before+1,'ordinary core still uses the existing TMDB detail; no extra request');
  assert.equal(titleOf(w.file),'The Matrix');
  assert.equal(titleSourceOf(w.file)?.source,'tmdb');
  assert.equal(titleSourceOf(w.file)?.field,'original_title');
  assert.equal(titleSourceOf(w.file)?.value,'The Matrix');
  assert.equal(titleSourceOf(w.file)?.anchor?.scheme,'tmdb');
  assert.deepEqual(locValues(w.file).filter(v=>v.startsWith('tmdb:')),['tmdb:Матрица'],'Russian display localization is unchanged and separate');
  assert.equal(done.report.originalTitle?.outcome,'attested');
  assert.ok(done.report.originalTitle?.value==='The Matrix'&&done.report.originalTitle.source==='tmdb');
  const coreFilm=JSON.parse(rows(w.file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0].j||'null');
  assert.equal(coreFilm?.coverage?.originalTitle?.outcome,'attested','durable G2 outcome on core/tmdb coverage note');
 }
 // all scalar fields already settled: reopen core, attest original_title without needing metadata fills
 {
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(titleOf(w.file),'The Matrix');
  // wipe title provenance to a blank admission-style title with no titleSource, keep metadata filled, reopen core
  assert.equal(sqlite(w.file,`UPDATE film SET original_title='',updated_at='${at(12)}' WHERE id='${FILM}';DELETE FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity';`).status,0);
  reopenCore(w.file);
  const before=fetchCount(up);
  const attest=await step(w,up,at(13));
  assert.equal(attest.state,'done');
  assert.equal(fetchCount(up),before+1,'settled scalars still reuse the same detail fetch');
  assert.equal(titleOf(w.file),'The Matrix','blank original is filled from the verified TMDB observation');
  assert.equal(titleSourceOf(w.file)?.source,'tmdb');
  assert.equal(meta(w.file).year,1999,'scalar metadata stays filled; title attestation does not require a metadata rewrite');
 }
 // same-value adoption: lower-rank discovery titleSource upgrades to tmdb without changing the string; localization untouched
 {
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(sqlite(w.file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','unresolved',NULL,NULL,'${JSON.stringify({titleSource:{source:'discovery',at:T}})}',NULL,NULL,NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET provenance_json=excluded.provenance_json,status='unresolved',authority=NULL;UPDATE film SET original_title='The Matrix' WHERE id='${FILM}';`).status,0);
  const locBefore=locValues(w.file);
  reopenCore(w.file);
  const adopt=await step(w,up,at(12));
  assert.equal(adopt.state,'done');
  assert.equal(titleOf(w.file),'The Matrix','same-value adoption keeps the string');
  assert.equal(titleSourceOf(w.file)?.source,'tmdb','and upgrades the ranked carrier');
  assert.deepEqual(locValues(w.file),locBefore,'display sources unchanged');
 }
 // protected owner / reviewed / dictionary: TMDB cannot overwrite
 for(const [label,setup] of [
  ['owner',`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed','owner',NULL,'${JSON.stringify({titleSource:{source:'owner',at:T}})}',NULL,'owner',NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='owner',provenance_json=excluded.provenance_json;UPDATE film SET original_title='Owner Title' WHERE id='${FILM}';`],
  ['dictionary',`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed','dictionary',NULL,'${JSON.stringify({titleSource:{source:'dictionary',at:T}})}',NULL,'dictionary',NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='dictionary',source='dictionary',provenance_json=excluded.provenance_json;UPDATE film SET original_title='Dictionary Title' WHERE id='${FILM}';`],
 ]){
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(sqlite(w.file,setup).status,0,label);
  const kept=titleOf(w.file);
  reopenCore(w.file);
  await step(w,up,at(12));
  assert.equal(titleOf(w.file),kept,label+' original is protected');
  assert.equal(titleSourceOf(w.file)?.source,label==='owner'?'owner':'dictionary',label+' titleSource kept');
 }
 // malformed / blank / anchor mismatch: typed, never clears a proven title; no extra fetch beyond the ordinary answer
 {
  const w=await world();
  const good=upstream({tm:movie({original_title:'Kept Original'})});
  await step(w,good);await step(w,good,at(11));
  assert.equal(titleOf(w.file),'Kept Original');
  assert.equal(titleSourceOf(w.file)?.source,'tmdb');
  for(const [name,tm] of [['blank',movie({original_title:''})],['unreadable',movie({original_title:7})],['mismatch',movie({id:1,original_title:'Other'})]]){
   reopenCore(w.file);
   const up=upstream({tm});
   await step(w,up,at(20));
   assert.equal(titleOf(w.file),'Kept Original',name+': does not clear a confirmed original');
   assert.equal(titleSourceOf(w.file)?.source,'tmdb',name+': provenance kept');
  }
 }
 // lower-rank legacy fallback is corrected; localization display stays Russian
 {
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(sqlite(w.file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','unresolved',NULL,NULL,'${JSON.stringify({titleSource:{source:'epg',at:T}})}',NULL,NULL,NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET provenance_json=excluded.provenance_json;UPDATE film SET original_title='EPG Fallback' WHERE id='${FILM}';`).status,0);
  reopenCore(w.file);
  await step(w,up,at(12));
  assert.equal(titleOf(w.file),'The Matrix');
  assert.equal(titleSourceOf(w.file)?.source,'tmdb');
  assert.equal(titleSourceOf(w.file)?.field,'original_title');
  assert.equal(titleSourceOf(w.file)?.value,'The Matrix');
  assert.ok(locValues(w.file).includes('tmdb:Матрица'));
 }
 // durable G2 outcomes for absent / unreadable observation without clearing a settled title path
 {
  const w=await world();
  const blank=upstream({tm:movie({original_title:''})});
  await step(w,blank);const doneBlank=await step(w,blank,at(11));
  assert.equal(doneBlank.report.originalTitle?.outcome,'missing');
  const coreBlank=JSON.parse(rows(w.file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0].j||'null');
  assert.equal(coreBlank?.coverage?.originalTitle?.outcome,'missing');
 }
 // P1.1a / P1.3a: equal-value owner/dictionary is classified from the STORED carrier (owner_kept / dictionary_kept), never attested_idempotent
 for(const [label,setup,want] of [
  ['owner',`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed','owner',NULL,'${JSON.stringify({titleSource:{source:'owner',at:T}})}',NULL,'owner',NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='owner',provenance_json=excluded.provenance_json;UPDATE film SET original_title='The Matrix' WHERE id='${FILM}';`,'owner_kept'],
  ['dictionary',`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed','dictionary',NULL,'${JSON.stringify({titleSource:{source:'dictionary',at:T,field:'original_title',value:'The Matrix'}})}',NULL,'dictionary',NULL,NULL,NULL,0,'none','${T}') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='dictionary',source='dictionary',provenance_json=excluded.provenance_json;UPDATE film SET original_title='The Matrix' WHERE id='${FILM}';`,'dictionary_kept'],
 ]){
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(sqlite(w.file,setup).status,0,label+' equal-value setup');
  reopenCore(w.file);
  const kept=await step(w,up,at(12));
  assert.equal(titleOf(w.file),'The Matrix',label+' equal-value title retained');
  assert.equal(titleSourceOf(w.file)?.source,label==='owner'?'owner':'dictionary',label+' carrier retained');
  assert.equal(kept.report.originalTitle?.outcome,want,label+' G2 from stored standing, not unit noop');
  const coreKept=JSON.parse(rows(w.file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0].j||'null');
  assert.equal(coreKept?.coverage?.originalTitle?.outcome,want,label+' durable coverage note matches stored postcondition');
 }
 // P1.1a: actual idempotent TMDB proof (value-bound carrier already matches) reports attested_idempotent after replay
 {
  const w=await world();
  const up=upstream({tm:movie({original_title:'The Matrix'})});
  await step(w,up);await step(w,up,at(11));
  assert.equal(titleSourceOf(w.file)?.field,'original_title');
  reopenCore(w.file);
  const again=await step(w,up,at(12));
  assert.equal(again.report.originalTitle?.outcome,'attested_idempotent');
  assert.equal(titleOf(w.file),'The Matrix');
  assert.equal(titleSourceOf(w.file)?.anchor?.value,'603');
 }
 // P1.3b: incomplete six-field core still retains a durable typed G2 outcome on the tmdb row (no invented complete settlement)
 {
  const w=await world();
  const incomplete=upstream({tm:movie({original_title:'The Matrix',images:undefined})});
  await step(w,incomplete);
  const out=await step(w,incomplete,at(11));
  assert.equal(out.state,'done');
  assert.equal(out.report.originalTitle?.outcome,'attested','G2 attestation may succeed while six-field core cannot settle');
  assert.equal(titleOf(w.file),'The Matrix');
  assert.equal(titleSourceOf(w.file)?.field,'original_title');
  const coreRow=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0]);
  assert.notEqual(coreRow.status,'complete');
  assert.notEqual(coreRow.status,'complete_with_gaps');
  assert.equal(coreRow.reason,'incomplete_core_coverage');
  assert.equal(coreRow.film?.coverage?.originalTitle?.outcome,'attested','durable G2 retained on repairable incomplete-core row');
  assert.equal(coreRow.sourceVersion,null,'six-field incompleteness still withholds a core version');
 }
 // P1.1b: concurrent owner change between G2 classification and settlement must not publish an attested coverage note for the stale witness (terminal + incomplete-core)
 {
  const bumpOwner=file=>{
   const prov=JSON.stringify({titleSource:{source:'owner',at:T,field:'original_title',value:'Owner Race'}}).replace(/'/g,"''");
   const when=at(99);
   assert.equal(sqlite(file,`UPDATE film SET original_title='Owner Race',updated_at='${when}' WHERE id='${FILM}';INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed','owner',NULL,'${prov}',NULL,'owner',NULL,NULL,NULL,0,'none','${when}') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='owner',source='owner',provenance_json=excluded.provenance_json,updated_at=excluded.updated_at;INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${FILM}',1,'${when}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at;`).status,0);
  };
  // Race after classification: any catalog_enrichment_state publish that carries the Film revision witness sees the owner bump first (guard fails → no durable G2).
  // putAtomicGuarded uses batch(); putRow uses prepare().run() — hook both.
  const raceHit=text=>/INSERT INTO catalog_enrichment_state/.test(text)&&/canonical_revision WHERE kind='film'/.test(text);
  const withRaceDb=file=>d1Standin(file,{
   onQuery:async text=>{if(raceHit(text))bumpOwner(file);},
   onBatch:async stmts=>{if(stmts.some(item=>raceHit(item.text)))bumpOwner(file);},
  });
  // terminal: scalars settled, blank title reopened — unit may attest, then owner races before G2 publish
  {
   const w=await world();
   const up=upstream({tm:movie({original_title:'The Matrix'})});
   await step(w,up);await step(w,up,at(11));
   assert.equal(sqlite(w.file,`UPDATE film SET original_title='',updated_at='${at(12)}' WHERE id='${FILM}';DELETE FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity';DELETE FROM canonical_revision WHERE kind='film' AND id='${FILM}';UPDATE catalog_enrichment_state SET film_json=NULL WHERE film_id='${FILM}' AND part='core';`).status,0);
   reopenCore(w.file);
   w.env.DB=withRaceDb(w.file);
   await step(w,up,at(13));
   assert.equal(titleOf(w.file),'Owner Race','concurrent owner write lands');
   assert.equal(titleSourceOf(w.file)?.source,'owner');
   const coreFilm=JSON.parse(rows(w.file,`SELECT film_json AS j FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0].j||'null');
   assert.equal(coreFilm?.coverage?.originalTitle??null,null,'revision-bound G2 publish is guarded out; no new coverage note');
   const tmdbStatus=rows(w.file,`SELECT status FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0]?.status;
   assert.ok(['due','deferred_repair'].includes(tmdbStatus),'moved Film revision keeps core/tmdb due for replan: '+tmdbStatus);
  }
  // incomplete-core: same revision-bound publish path
  {
   const w=await world();
   w.env.DB=withRaceDb(w.file);
   const incomplete=upstream({tm:movie({original_title:'The Matrix',images:undefined})});
   await step(w,incomplete);
   const out=await step(w,incomplete,at(11));
   assert.equal(titleOf(w.file),'Owner Race');
   const coreRow=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0]);
   assert.notEqual(coreRow.film?.coverage?.originalTitle?.outcome,'attested','incomplete-core G2 publication is revision-bound against concurrent owner');
   assert.notEqual(coreRow.reason,'incomplete_core_coverage','repairable G2 row is not published when the Film revision moved');
   assert.ok(out.report.originalTitle==null||out.report.originalTitle.outcome!=='attested'||coreRow.status==='due');
  }
  // P1.1c: owner changes after first classification and before repairable publish — must not pair a stale attested outcome with a freshly re-read revision
  {
   const w=await world();
   let titleReads=0,bumped=false;
   const titleFactsHit=text=>/original_title AS original_title/.test(text)&&/canonical_revision WHERE kind='film'/.test(text);
   w.env.DB=d1Standin(w.file,{
    onQuery:async text=>{
     if(titleFactsHit(text)){
      titleReads++;
      // A second title-facts read after classification is the stale-mix window: bump so a fresh witness would disagree with the first outcome.
      if(titleReads>=2&&!bumped){bumped=true;bumpOwner(w.file);}
     }
     // With the pair kept together there is no second read: bump before the revision-guarded repairable publish instead.
     if(raceHit(text)&&titleReads>=1&&!bumped){bumped=true;bumpOwner(w.file);}
    },
    onBatch:async stmts=>{
     if(stmts.some(item=>raceHit(item.text))&&titleReads>=1&&!bumped){bumped=true;bumpOwner(w.file);}
    },
   });
   const incomplete=upstream({tm:movie({original_title:'The Matrix',images:undefined})});
   await step(w,incomplete);
   assert.equal(sqlite(w.file,`UPDATE film SET original_title='Kept',updated_at='${T}' WHERE id='${FILM}';DELETE FROM film_dimension WHERE film_id='${FILM}' AND dimension='identity';DELETE FROM canonical_revision WHERE kind='film' AND id='${FILM}';UPDATE catalog_enrichment_state SET film_json=NULL WHERE film_id='${FILM}' AND part='core';`).status,0);
   reopenCore(w.file);
   titleReads=0;bumped=false;
   await step(w,incomplete,at(11));
   assert.ok(bumped,'owner race landed after classification');
   assert.equal(titleReads,1,'repairable publish reuses the classified pair — no second title-facts read');
   assert.equal(titleOf(w.file),'Owner Race');
   const coreRow=PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb'`)[0]);
   assert.notEqual(coreRow.film?.coverage?.originalTitle?.outcome,'attested','stale attested must not publish under a moved Film revision');
   assert.ok(['due','deferred_repair'].includes(coreRow.status),'repairable G2 guarded out when the witness moved after classification: '+coreRow.status);
  }
 }
}

// ---- ADR 0219 amendment 2026-12-26: a part that answers `not found` is not woken by source recovery and stops at the 20th failure ----
{
 const gone=(()=>{const inner=upstream({});const impl=async url=>String(url).startsWith('https://api.themoviedb.org/')?(impl.calls.push(String(url)),res(404,'{}')):inner(url);impl.calls=[];return impl;});
 const tmdbRows=file=>rows(file,`SELECT part,status,reason,failures,retry_at FROM catalog_enrichment_state WHERE film_id='${FILM}' AND source='tmdb' AND part<>'release' ORDER BY part`);
 // a step days later needs its own lease: an expired one writes nothing and would prove nothing
 const later=async(w,fetchImpl,day,over={})=>{w.leaseId=(await S.acquireLease(w.env,{leaseId:'lease-gone-'+(n++)+'-aaaaaaaa',now:at(day*86400)})).leaseId;return step(w,fetchImpl,at(day*86400),over);};
 const set=(file,sql)=>assert.equal(sqlite(file,sql).status,0);
 const make=async(over={})=>{const w=await world({lid:null,...over});await step(w,gone());await step(w,gone(),at(11));return w;};
 // the 19th failure still retries, the 20th stops; rows already past the bound stop on their next attempt, a core-only pick included, and take the source's sibling rows with them
 for(const [before,parts] of [[18,null],[19,null],[154,['core']]]){
  const w=await make();
  set(w.file,`UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',failure_signature='not_found',failures=${before},retry_at=NULL WHERE part='core' AND source='tmdb';UPDATE catalog_enrichment_state SET failure_class='repairable',failure_signature='not_found',failures=2,retry_at=NULL WHERE part<>'core' AND source='tmdb'`);
  await step(w,gone(),at(20),parts?{parts}:{});
  const got=tmdbRows(w.file);
  if(before===18){assert.deepEqual(got.map(r=>r.status),['deferred_repair','due','due'],'the 19th failure keeps retrying');assert.ok(got[0].retry_at>at(20));continue;}
  assert.deepEqual(got.map(r=>[r.part,r.status,r.reason,r.retry_at]),['core','credits','localization'].map(part=>[part,'needs_attention','not_found_stopped',null]),'stopped from '+before);
  const quiet=gone();
  await later(w,quiet,90);
  assert.equal(quiet.calls.length,0,'a stopped Film is never asked again');
  // a changed anchor (successor or owner choice) reopens it
  set(w.file,`UPDATE film_external_id SET value='604' WHERE scheme='tmdb' AND film_id='${FILM}'`);
  assert.equal((await later(w,gone(),91)).state,'replan');
  assert.deepEqual(tmdbRows(w.file).map(r=>[r.status,r.failures]),[['due',0],['due',0],['due',0]]);
 }
 // other repairable failures stay non-terminal
 {
  const w=await make();
  set(w.file,"UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',failure_signature='unreadable_translations',failures=60,retry_at=NULL WHERE part='localization' AND source='tmdb'");
  await step(w,upstream({tm:movie({translations:{}})}),at(20));
  const row=tmdbRows(w.file).find(r=>r.part==='localization');
  assert.deepEqual([row.status,row.failures],['deferred_repair',61]);
 }
 // source recovery never wakes a `not found` item
 {
  const w=await world({lid:null});
  const FAR='2099-01-01T00:00:00.000Z',OLD='2026-11-26T08:00:00.000Z';
  set(w.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:900',2,NULL,'O','${T}'),('film:tmdb:901',2,NULL,'P','${T}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,failure_signature,failures,retry_at,due_since,updated_at) VALUES ('film:tmdb:900','core','tmdb',0,'deferred_repair','repairable','not_found',7,'${FAR}','${T}','${OLD}'),('film:tmdb:901','core','tmdb',0,'deferred_repair','repairable','unexpected_redirect',7,'${FAR}','${T}','${OLD}')`);
  await step(w,upstream({}));
  await step(w,upstream({}),at(11));
  assert.deepEqual(rows(w.file,"SELECT film_id,retry_at FROM catalog_enrichment_state WHERE film_id<>'"+FILM+"' ORDER BY film_id").map(r=>r.retry_at),[FAR,null]);
 }
 // a Letterboxd page that stopped as `not found` must not leave the TMDB core asked for ever
 {
  const w=await world();
  const lost=upstream({lb:'404'});
  await step(w,lost);
  await step(w,lost,at(11));
  set(w.file,"UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',failure_signature='not_found',failures=19,retry_at=NULL WHERE source='letterboxd' AND part<>'film'");
  await step(w,lost,at(20));
  const core=source=>PR.rowView(rows(w.file,`SELECT * FROM catalog_enrichment_state WHERE part='core' AND source='${source}'`)[0]);
  assert.deepEqual([core('letterboxd').status,core('letterboxd').reason],['needs_attention','not_found_stopped']);
  assert.deepEqual([core('tmdb').status,core('tmdb').failures],['due',0],'the TMDB core that only waits for the agreement is not stopped');
  assert.equal(core('tmdb').retryAt,at(20+86400),'it is parked for a day');
  const soon=upstream({lb:'404'});
  await later(w,soon,0.5);
  assert.equal(soon.calls.length,0,'no sibling row re-selects the Film inside the park: '+soon.calls.join(' '));
  const next=upstream({lb:'404'});
  await later(w,next,2);
  assert.ok(next.calls.every(url=>!url.includes('boxd')),'the stopped page is not asked again');
  assert.equal(core('tmdb').retryAt,at(3*86400),'and parked again: once a day, not every tick');
 }
 // only CONSECUTIVE `not found` answers count
 {
  const w=await make();
  set(w.file,"UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',failure_signature='unreadable_translations',failures=60,retry_at=NULL WHERE source='tmdb' AND part<>'film'");
  await step(w,gone(),at(20));
  assert.deepEqual(tmdbRows(w.file).map(r=>[r.status,r.failures]),[['deferred_repair',61],['deferred_repair',61],['deferred_repair',61]],'one 404 after other failures stops nothing');
  assert.equal(tmdbRows(w.file)[0].retry_at,at(20+86400),'and the backoff stays');
  set(w.file,"UPDATE catalog_enrichment_state SET failures=failures+18,retry_at=NULL WHERE source='tmdb' AND part<>'film'");
  await step(w,gone(),at(21));
  assert.deepEqual(tmdbRows(w.file).map(r=>r.status),['needs_attention','needs_attention','needs_attention'],'the twentieth `not found` in a row stops');
 }
 // a published credits chunk is completed from D1 whatever the source answers: neither the outcome nor the sweep stops it
 {
  const w=await world({lid:null});
  await step(w,upstream({}));
  await step(w,upstream({}),at(11));
  set(w.file,"UPDATE catalog_enrichment_state SET status='due',failures=40,failure_class='repairable',failure_signature='not_found',retry_at=NULL WHERE source='tmdb' AND part IN ('core','credits')");
  assert.ok(rows(w.file,"SELECT expected_json FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'")[0].expected_json);
  const lost=gone();
  await later(w,lost,1,{budget:{canStart:()=>false}});
  const got=tmdbRows(w.file);
  assert.deepEqual([got.find(r=>r.part==='core').status,got.find(r=>r.part==='credits').status],['needs_attention','deferred_repair']);
  await later(w,gone(),3);
  assert.equal(tmdbRows(w.file).find(r=>r.part==='credits').status,'complete','the chunk resumes from D1');
 }
}

console.log('catalog enrichment producer: ok');
