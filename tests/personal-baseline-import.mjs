// AIR-902 (ADR 0246 G2, Stage A): the freeze assembler, the create-only import package, its chunk runner and the delta planner.
// Synthetic data only; every database is a scratch SQLite built from the REAL migration chain plus the Personal schema (tests/personal-facts-support.mjs).
//  A freeze: read-only statements, assembly, stability and consistency refusals, planner round trip
//  B package: plan verification, accounting, determinism, bounds, tamper evidence
//  C scratch D1: apply, floor parity zero, replay, stale pins, conflicting rows, partial state, lost reply, atomic abort, stage guard, dormant reader
//  D delta: concurrent legacy updates, regressions, removals, settlement
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {FREEZE_READS,isReadOnlyStatement,assembleFreezeBundle,collectFreezeRaw,rowSetDigest,manifestDigest,DOCUMENT_KEYS,RECORD_PREFIX} from '../src/personal-baseline-freeze.js';
import {buildImportPackage,verifyPackage,verifyPlan,classifyChunk,createImportRun,verifyImported,planBaselineDelta,DEFAULT_CHUNK_STATEMENTS,GUARD_SQL} from '../src/personal-baseline-import.js';
import {observe,floorParity,readFilms} from '../src/personal-facts.js';
import {world,markerSql,sql,rows,filmSql} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const SCAN_AT=T(3);
const AT='2026-12-10T09:00:00.000Z';
const hex=ch=>ch.repeat(64);
const obs=async(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null}={})=>{const o=await observe({factKey,fact,value,observedAt,source,sourceRef});return ingestedAt?{...o,ingestedAt}:o;};
const claim=(filmId,scheme,value)=>({film_id:filmId,scheme,value,trusted:1,conflicting:0});

// ---- the legacy store as raw D1 rows (what FREEZE_READS would return) ----
const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};
async function rawLegacy({generation=7}={}){
 const aRating=await obs('tmdb-101','rating',4,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const aWatched=await obs('tmdb-101','watched',true,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const bFirst={kind:'first_observed',recordedAt:T(2),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('b'),previous:null};
 const records={
  'tmdb-101':{schemaVersion:1,factKey:'tmdb-101',links:{letterboxd:'aaa',tmdb:'101'},rating:aRating,watched:aWatched,
   ratingHistory:[{kind:'first_observed',recordedAt:T(3),value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',sourceRef:'scan1',observationId:aRating.observationId,previous:null}]},
  'lb-bbb':{schemaVersion:1,factKey:'lb-bbb',links:{letterboxd:'bbb',tmdb:null},rating:await obs('lb-bbb','rating',2.5,T(4),'owner'),watched:await obs('lb-bbb','watched',false,T(4),'owner'),ratingHistory:[bFirst]},
  // a second record of film:b under its tmdb key: its older rating loses to the lb-bbb rating but keeps its provenance as settled evidence
  'tmdb-202':{schemaVersion:1,factKey:'tmdb-202',links:{letterboxd:'bbb',tmdb:'202'},rating:await obs('tmdb-202','rating',2,T(1),'owner'),
   ratingHistory:[JSON.parse(JSON.stringify(bFirst)),{kind:'changed',recordedAt:T(2,30),value:2,observedAt:T(3),source:'owner',sourceRef:null,observationId:hex('c'),previous:{value:2.5,observedAt:T(2),source:'owner',observationId:hex('b')}},
    {kind:'rolled_back',recordedAt:T(2,40),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('d'),previous:{value:2,observedAt:T(3),source:'owner',observationId:hex('c')}}]},
  // no Film claim at all: stays a pending source observation, never a fact
  'lb-ccc':{schemaVersion:1,factKey:'lb-ccc',links:{letterboxd:'ccc',tmdb:null},rating:await obs('lb-ccc','rating',1.5,T(4),'letterboxd_diary',{sourceRef:'entry-c',ingestedAt:T(4,10)})},
  // contradictory values for one immutable source record: held as conflict
  'lb-ggg':{schemaVersion:1,factKey:'lb-ggg',links:{letterboxd:'ggg',tmdb:null},rating:await obs('lb-ggg','rating',1.5,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
  'tmdb-606':{schemaVersion:1,factKey:'tmdb-606',links:{letterboxd:'ggg',tmdb:'606'},rating:await obs('tmdb-606','rating',2,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
  // an invalid observation: excluded with a reason, never imported
  'lb-bad':{schemaVersion:1,factKey:'lb-bad',links:{letterboxd:'bad',tmdb:null},rating:{value:99,observedAt:T(4),source:'owner',sourceRef:null,observationId:hex('e')}},
 };
 const documents=[
  ...docRows(DOCUMENT_KEYS.links,{'letterboxd:aaa':'tmdb-101','tmdb:101':'tmdb-101','letterboxd:bbb':'lb-bbb','tmdb:202':'tmdb-202','letterboxd:ccc':'lb-ccc','letterboxd:ggg':'lb-ggg','tmdb:606':'tmdb-606'}),
  ...docRows(DOCUMENT_KEYS.filmsListScan,{schemaVersion:1,scanId:'scan1',observedAt:SCAN_AT,total:2,films:{aaa:4,bbb:2.5}},'e2',40),
  ...docRows(DOCUMENT_KEYS.conflicts,{}),
  ...Object.entries(records).flatMap(([k,v])=>docRows(RECORD_PREFIX+k+'.json',v,'r-'+k)),
 ];
 const claims=[claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101'),claim('film:b','letterboxd','bbb'),claim('film:b','tmdb','202'),claim('film:g','letterboxd','ggg'),claim('film:g','tmdb','606')];
 const watchlist={current:{version:2,snapshot_id:'s2',revision:3,effects_drained_version:2},snapshots:[{snapshot_id:'s1',version:1,observed_at:T(1)},{snapshot_id:'s2',version:2,observed_at:T(2)}],
  members:[{snapshot_id:'s1',lid:'aaa'},{snapshot_id:'s2',lid:'aaa'}],changes:[{snapshot_id:'s2',kind:'added',lid:'aaa'}],ledger:[{lid:'zzz',state:'pending',first_seen_version:2}]};
 return {pins:{before:{ratings:{mode:'d1',cutover:'open',generation},claimAuthority:{mode:'r2',cutover:'open',generation:0},watchlistCurrent:{version:2,snapshot_id:'s2',revision:3,effects_drained_version:2}},after:{}},documents,claims,watchlist};
}
// A synthetic legacy store that a test edits is re-pinned from its rows (what a consistent two-pass read of the edited store would report);
// the refusal tests below call `assembleFreezeBundle` directly on a deliberately inconsistent raw instead.
const setsOf=raw=>({documents:raw.documents,claims:raw.claims,snapshots:raw.watchlist.snapshots,members:raw.watchlist.members,changes:raw.watchlist.changes,ledger:raw.watchlist.ledger});
const digestsOf=async raw=>Object.fromEntries(await Promise.all(Object.entries(setsOf(raw)).map(async([k,v])=>[k,await rowSetDigest(v)])));
const repin=async raw=>{
 const enc=new TextEncoder(),w=raw.watchlist;
 const pin={ratings:raw.pins.before.ratings,claimAuthority:raw.pins.before.claimAuthority,watchlistCurrent:raw.pins.before.watchlistCurrent,
  inventory:{documents:{parts:raw.documents.length,keys:new Set(raw.documents.map(d=>d.key)).size,bytes:raw.documents.reduce((n,d)=>n+enc.encode(d.body).length,0)},
   claims:{n:raw.claims.length,trusted:raw.claims.reduce((n,c)=>n+c.trusted,0),conflicting:raw.claims.reduce((n,c)=>n+c.conflicting,0)},
   watchlist:{snapshots:w.snapshots.length,members:w.members.length,changes:w.changes.length,ledger:w.ledger.length}},rowSets:await digestsOf(raw)};
 return {...raw,pins:{before:pin,after:JSON.parse(JSON.stringify(pin))}};
};
const freeze=async(raw,id='freeze-902')=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(7)});
async function planOf(raw,id){return planPersonalBaseline(await freeze(raw,id));}
const FILMS=['film:a','film:b','film:g'];
const scratch=(opts={})=>{const w=world({films:FILMS,stageA:false,...opts});return {...w,db:w.env.DB};};

// ================= A freeze =================
{
 for(const [name,[statement]] of Object.entries(FREEZE_READS).map(([n,f])=>[n,[f()[0]]]))assert.ok(isReadOnlyStatement(statement),'freeze read '+name+' is a SELECT');
 assert.ok(!isReadOnlyStatement('UPDATE x SET y=1'));assert.ok(!isReadOnlyStatement('SELECT 1; DROP TABLE x'));
 // keyset reads carry their cursor in the bound parameters, never in the SQL text
 const [pageSql,pageParams]=FREEZE_READS.documentsPage({key:'letterboxd/facts/films/lb-x.json',part:3});
 assert.ok(/ORDER BY key,part LIMIT \?$/.test(pageSql)&&pageParams.includes('letterboxd/facts/films/lb-x.json')&&pageParams.includes(3));

 const raw=await rawLegacy();
 const bundle=await freeze(raw);
 assert.equal(bundle.manifest.complete,true);
 assert.equal(bundle.manifest.freeze.authority.ratings.generation,7);
 assert.equal(bundle.manifest.freeze.recordDocuments,7);
 assert.deepEqual(bundle.manifest.freeze.absent,['diaryHistory'],'a missing optional document is recorded as absent, not invented');
 assert.equal(bundle.documents.diaryHistory,null);
 assert.equal(bundle.documents.reassignments,null);
 // multi-part documents reassemble exactly (the scan was written in 40-byte parts)
 assert.ok(raw.documents.filter(r=>r.key===DOCUMENT_KEYS.filmsListScan).length>1);
 assert.equal(bundle.documents.filmsListScan.scanId,'scan1');
 // reproducible: shuffled raw rows give identical pins and manifest digest
 const shuffled={...raw,documents:[...raw.documents].reverse(),claims:[...raw.claims].reverse()};
 const again=await freeze(shuffled);
 assert.deepEqual(again.manifest.documents,bundle.manifest.documents);
 assert.equal(await manifestDigest(again),await manifestDigest(bundle));
 // one shared definition with the AIR-901 planner: the SHA-256 of the WHOLE manifest, `complete` included
 assert.equal(await manifestDigest(bundle),await sectionDigest(bundle.manifest));
 assert.equal(bundle.manifest.complete,true);
 assert.notEqual(await manifestDigest(bundle),await sectionDigest({id:bundle.manifest.id,frozenAt:bundle.manifest.frozenAt,documents:bundle.manifest.documents,freeze:bundle.manifest.freeze}),'the digest covers the whole manifest, not a subset');
 // the assembled bundle is consumed by the I3 planner unchanged
 const plan=await planPersonalBaseline(bundle);
 assert.equal(plan.manifestId,'freeze-902');
 // refusals: the raw rows are handed over exactly as a consistent read would return them, then one thing is made wrong
 const strict=(mutate,code,label)=>(async()=>{const r=await repin(await rawLegacy());await mutate(r);await assert.rejects(assembleFreezeBundle(r,{manifestId:'x',frozenAt:T(7)}),e=>e.code===code,label||code);})();
 await strict(r=>{r.pins.after.ratings={...r.pins.after.ratings,generation:8};},'freeze_unstable','ratings generation moved');
 await strict(r=>{r.pins.after=undefined;},'freeze_unstable','after pin missing');
 await strict(r=>{r.pins.before.ratings={mode:'r2',cutover:'open',generation:7};r.pins.after.ratings={mode:'r2',cutover:'open',generation:7};},'freeze_unstable','ratings authority not d1/open');
 await strict(r=>{r.pins.after.claimAuthority={...r.pins.after.claimAuthority,generation:5};},'freeze_unstable','claim authority moved');
 await strict(r=>{r.pins.after.watchlistCurrent={...r.pins.after.watchlistCurrent,revision:9};},'freeze_unstable','watchlist pointer revision moved');
 await strict(r=>{r.pins.after.inventory.claims.n+=1;},'freeze_unstable','claim inventory moved');
 await strict(r=>{r.pins.after.inventory.watchlist.members+=1;},'freeze_unstable','watchlist inventory moved');
 await strict(r=>{r.pins.before.inventory.documents.parts+=1;r.pins.after.inventory.documents.parts+=1;},'freeze_incomplete','a document part was dropped (terminal page lost)');
 await strict(r=>{r.documents=r.documents.filter(d=>!(d.key===DOCUMENT_KEYS.filmsListScan&&d.part===1));},'freeze_incomplete','terminal part of a multi-part document missing');
 await strict(r=>{r.documents=r.documents.filter(d=>d.key!==RECORD_PREFIX+'lb-ccc.json');},'freeze_incomplete','a whole record document omitted');
 await strict(r=>{r.documents=r.documents.filter(d=>d.key!==DOCUMENT_KEYS.links);},'freeze_incomplete','links document missing is never mapped to an empty links map');
 await strict(r=>{r.claims=r.claims.slice(1);},'freeze_incomplete','a claim row omitted');
 await strict(r=>{r.watchlist.members.pop();},'freeze_incomplete','a watchlist witness row omitted');
 await strict(r=>{r.watchlist.snapshots.shift();},'freeze_incomplete','a retained (pruned) snapshot omitted');
 await strict(r=>{r.watchlist.snapshots.pop();},'freeze_inconsistent','the pointer names a pruned snapshot');
 await strict(r=>{const d=r.documents.find(x=>x.key===DOCUMENT_KEYS.filmsListScan&&x.part===1);d.etag='other';},'freeze_inconsistent','mixed etags');
 await strict(r=>{r.documents.find(x=>x.key===DOCUMENT_KEYS.links).body='{not json';const bytes=r.documents.reduce((m,d)=>m+Buffer.byteLength(d.body),0);r.pins.before.inventory.documents.bytes=bytes;r.pins.after.inventory.documents.bytes=bytes;},'freeze_inconsistent','unparsable document');
 await strict(r=>{r.watchlist.current={version:9,snapshot_id:'nope'};r.pins.before.watchlistCurrent=r.watchlist.current;r.pins.after.watchlistCurrent=r.watchlist.current;},'freeze_inconsistent','pointer names no retained snapshot');
 await assert.rejects(assembleFreezeBundle(raw,{manifestId:'',frozenAt:T(7)}),e=>e.code==='invalid_manifest_id');
 await assert.rejects(assembleFreezeBundle({documents:raw.documents,claims:raw.claims,watchlist:raw.watchlist},{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable','a raw without pins is refused');
}

// ---- the real schema: SQL, keyset pagination, pins and inventory over a scratch D1 built from the migration chain ----
const canonicalOf=v=>JSON.stringify(v);
const literal=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const loadLegacy=(file,raw)=>{
 const stamp='2026-12-06T09:00:00.000Z',sha=hex('a');
 const out=[];
 for(const d of raw.documents)out.push(`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${literal(d.key)},${d.part},${literal(d.body)},${literal(d.etag)},'${stamp}');`);
 for(const c of raw.claims)out.push(`INSERT INTO film_external_id VALUES (${literal(c.film_id)},${literal(c.scheme)},${literal(c.value)},${c.trusted},${c.conflicting},NULL);`);
 for(const sn of raw.watchlist.snapshots)out.push(`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('${sn.snapshot_id}','at-${sn.snapshot_id}',1,'${sha}','${stamp}');`);
 for(const sn of raw.watchlist.snapshots)out.push(`INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('${sn.snapshot_id}',${sn.version},'scan-${sn.snapshot_id}','${sn.observed_at}','${stamp}',1,'${sha}',${sn.version-1});`);
 raw.watchlist.members.forEach((m,i)=>out.push(`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES ('${m.snapshot_id}',${i},'${m.lid}','t','https://letterboxd.com/film/${m.lid}/');`));
 raw.watchlist.changes.forEach((c,i)=>out.push(`INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal) VALUES ('${c.snapshot_id}','${c.kind}','${c.lid}',${i});`));
 for(const sn of raw.watchlist.snapshots)out.push(`UPDATE watchlist_current SET version=${sn.version},snapshot_id='${sn.snapshot_id}',list_sha256='${sha}',film_count=1,revision=revision+1,updated_at='${stamp}' WHERE id=1;`);
 for(const l of raw.watchlist.ledger)out.push(`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,updated_at) VALUES ('${l.lid}','s2',${l.first_seen_version},'${l.state}',0,'${stamp}');`);
 sql(file,out.join('\n'));
};
{
 const legacy=await rawLegacy();
 const {file,db}=scratch();
 loadLegacy(file,legacy);
 const collected=await collectFreezeRaw(db,{pageSize:2});
 assert.equal(canonicalOf(collected.pins.before),canonicalOf(collected.pins.after),'a quiet store reads identical pins before and after');
 assert.ok(collected.documents.length>legacy.documents.length-1,'every part is read across several pages of two rows');
 assert.equal(collected.claims.length,legacy.claims.length);
 assert.equal(collected.watchlist.members.length,2);
 const real=await assembleFreezeBundle(collected,{manifestId:'freeze-902',frozenAt:T(7)});
 const synthetic=await freeze(legacy);
 const pinOf=(b,key)=>b.manifest.documents.find(d=>d.key===key).sha256;
 for(const key of ['links','records','claims','filmsListScan','conflicts'])assert.equal(pinOf(real,key),pinOf(synthetic,key),'section '+key+' read through the real SQL equals the synthetic rows');
 assert.equal(real.manifest.freeze.inventory.documents.parts,legacy.documents.length);
 assert.equal(real.manifest.freeze.authority.watchlist.revision,3,'the Watchlist pointer revision pin is recorded');
 // the page size does not change the freeze
 const big=await assembleFreezeBundle(await collectFreezeRaw(db,{pageSize:500}),{manifestId:'freeze-902',frozenAt:T(7)});
 assert.equal(await manifestDigest(big),await manifestDigest(real));
 await assert.rejects(collectFreezeRaw(db,{pageSize:0}),e=>e.code==='invalid_page_size');
 await assert.rejects(collectFreezeRaw(db,{pageSize:501}),e=>e.code==='invalid_page_size');
 // a read-only statement guard: the collector refuses to run anything else
 assert.ok(Object.values(FREEZE_READS).every(f=>isReadOnlyStatement(f()[0])));

 // a store without its links document: the freeze refuses (no silent empty links map)
 {const w=scratch();loadLegacy(w.file,legacy);sql(w.file,`DELETE FROM ratings_document WHERE key='${DOCUMENT_KEYS.links}'`);
  await assert.rejects(async()=>assembleFreezeBundle(await collectFreezeRaw(w.db,{pageSize:3}),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_incomplete');}
 // a concurrent Film claim mutation DURING the read: the claim authority/inventory pins differ before and after
 {const w=scratch();loadLegacy(w.file,legacy);let fired=false;
  const wrapped={prepare:text=>{if(!fired&&/FROM film_external_id/.test(text)&&/ORDER BY/.test(text)){fired=true;sql(w.file,"INSERT INTO film_external_id VALUES ('film:g','letterboxd','zzz',1,0,NULL)");}return w.db.prepare(text);},batch:l=>w.db.batch(l)};
  await assert.rejects(async()=>assembleFreezeBundle(await collectFreezeRaw(wrapped,{pageSize:3}),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable');
  assert.ok(fired);}
 // a concurrent Watchlist publication DURING the read moves the pointer pin
 {const w=scratch();loadLegacy(w.file,legacy);let fired=false;
  const wrapped={prepare:text=>{if(!fired&&/FROM watchlist_member/.test(text)&&/ORDER BY/.test(text)){fired=true;const sha=hex('b');
    sql(w.file,`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('s3','a3',1,'${sha}','2026-12-06T09:00:00.000Z');INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('s3',3,'scan3','${T(3)}','2026-12-06T09:00:00.000Z',1,'${sha}',2);UPDATE watchlist_current SET version=3,snapshot_id='s3',list_sha256='${sha}',film_count=1,revision=revision+1,updated_at='2026-12-06T09:00:00.000Z' WHERE id=1;`);}return w.db.prepare(text);},batch:l=>w.db.batch(l)};
  await assert.rejects(async()=>assembleFreezeBundle(await collectFreezeRaw(wrapped,{pageSize:3}),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable');
  assert.ok(fired);}
 // same-size mutations between the two passes (counts, pointer and authority rows all stay identical): a claim replaced by another value, a trusted flag
 // swapped, a ledger state changed. The row-set digests of the two passes differ, so the freeze refuses.
 for(const [label,pattern,mutation,nth] of [
  ['claim replaced with the same count',/FROM film_external_id/,"UPDATE film_external_id SET value='999' WHERE scheme='tmdb' AND value='606'",4],
  ['claim moved to another Film',/FROM film_external_id/,"UPDATE film_external_id SET film_id='film:b' WHERE scheme='tmdb' AND value='606'",4],
  ['trusted flag swapped',/FROM film_external_id/,"DROP INDEX film_external_id_one_trusted;UPDATE film_external_id SET trusted=0 WHERE scheme='tmdb' AND value='606';UPDATE film_external_id SET conflicting=1 WHERE scheme='tmdb' AND value='101'",4],
  ['ledger state changed',/FROM watchlist_admission_pending/,"UPDATE watchlist_admission_pending SET state='resolved' WHERE lid='zzz'",2],
 ]){
  const w=scratch();loadLegacy(w.file,legacy);let seen=0,fired=false;
  const wrapped={prepare:text=>{if(pattern.test(text)&&/ORDER BY/.test(text)&&++seen===nth&&!fired){fired=true;sql(w.file,mutation);}return w.db.prepare(text);},batch:l=>w.db.batch(l)};
  await assert.rejects(async()=>assembleFreezeBundle(await collectFreezeRaw(wrapped,{pageSize:3}),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable',label);
  assert.ok(fired,label+' fired');
 }
 // malformed read results: a missing result array, a page larger than its limit, repeated cursor keys
 {const w=scratch();loadLegacy(w.file,legacy);
  const bad=(patch)=>({prepare:text=>{const st=w.db.prepare(text);if(!/FROM film_external_id/.test(text)||!/ORDER BY/.test(text))return st;return {bind:(...a)=>({first:()=>st.bind(...a).first(),all:async()=>patch(await st.bind(...a).all())})};},batch:l=>w.db.batch(l)});
  await assert.rejects(collectFreezeRaw(bad(()=>({})),{pageSize:3}),e=>e.code==='freeze_inconsistent');
  await assert.rejects(collectFreezeRaw(bad(r=>({results:[...r.results,...r.results,...r.results,...r.results]})),{pageSize:3}),e=>e.code==='freeze_inconsistent');
  await assert.rejects(collectFreezeRaw(bad(r=>({results:r.results.length>1?[r.results[0],r.results[0]]:r.results})),{pageSize:3}),e=>e.code==='freeze_inconsistent');
 }
 // a required links document that is JSON null (or an array) is malformed content, never an empty index
 for(const body of ['null','[]','"x"']){
  const r=await rawLegacy();r.documents.find(d=>d.key===DOCUMENT_KEYS.links).body=body;
  await assert.rejects(async()=>assembleFreezeBundle(await repin(r),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_inconsistent','links '+body);
 }
 // the ratings generation moving during the read
 {const w=scratch();loadLegacy(w.file,legacy);let fired=false;
  const wrapped={prepare:text=>{if(!fired&&/FROM ratings_document/.test(text)&&/ORDER BY/.test(text)){fired=true;sql(w.file,'UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1');}return w.db.prepare(text);},batch:l=>w.db.batch(l)};
  await assert.rejects(async()=>assembleFreezeBundle(await collectFreezeRaw(wrapped,{pageSize:3}),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable');}
}

// ================= B package =================
const raw0=await rawLegacy();
const plan0=await planOf(raw0);
const pkg0=await buildImportPackage(plan0,{at:AT});
{
 const a=plan0.accounting;
 assert.equal(a.personal.input,a.personal.attributed+a.personal.duplicate+a.personal.pending+a.personal.conflict+a.personal.excluded);
 assert.equal(plan0.floorParity.missingFact,0);assert.equal(plan0.floorParity.olderThanFloor,0);
 assert.ok(a.personal.pending>=1&&a.personal.conflict>=2&&a.personal.excluded>=1,'the fixture exercises pending, conflict and excluded');
 const c=pkg0.accounting.counts;
 assert.equal(c.facts,plan0.plannedFacts.length);assert.equal(c.floors,plan0.plannedFloors.length);assert.equal(c.history,plan0.plannedHistory.length);
 assert.equal(c.openObservations,plan0.sourceObservations.length);assert.ok(c.settledEvidence>=1,'an attributed non-effective observation keeps its provenance');
 assert.equal(c.lineage,plan0.lineage.length);
 assert.equal(pkg0.accounting.rows,pkg0.chunks.reduce((n,x)=>n+x.items.length,0));
 assert.equal(pkg0.accounting.notImported.excluded,a.personal.excluded);assert.equal(pkg0.accounting.notImported.viewings,'stage_b');
 assert.equal(pkg0.createOnly,true);assert.equal(pkg0.liveExecution,false);
 // order: facts (fact before its floor), history, source observations, lineage; every chunk opens with the stage guard
 const kinds=pkg0.chunks.map(x=>x.kind);assert.deepEqual([...kinds],[...kinds].sort((x,y)=>['facts','history','source_observations','lineage'].indexOf(x)-['facts','history','source_observations','lineage'].indexOf(y)));
 for(const chunk of pkg0.chunks){
  assert.equal(chunk.statements[0][0],GUARD_SQL);
  assert.ok(chunk.statements.length<=DEFAULT_CHUNK_STATEMENTS);
  for(const [statement,params] of chunk.statements.slice(1)){assert.ok(/^INSERT INTO /.test(statement)&&!/OR (IGNORE|REPLACE)|ON CONFLICT/i.test(statement));assert.ok(params.length<=100);}
  const factKeys=chunk.items.filter(i=>i.table==='personal_fact').map(i=>i.key.film_id+'|'+i.key.kind);
  chunk.items.forEach((item,index)=>{if(item.table==='personal_floor')assert.ok(chunk.items.slice(0,index).some(p=>p.table==='personal_fact'&&p.key.film_id===item.key.film_id&&p.key.kind===item.key.kind),'floor follows its fact in the same chunk');});
  assert.ok(factKeys.length>=0);
 }
 // deterministic and ordering-independent
 const shuffledPlan=await planOf({...raw0,documents:[...raw0.documents].reverse(),claims:[...raw0.claims].reverse()});
 assert.equal(shuffledPlan.digest,plan0.digest);
 assert.equal((await buildImportPackage(shuffledPlan,{at:AT})).packageDigest,pkg0.packageDigest);
 assert.notEqual((await buildImportPackage(plan0,{at:T(9)})).packageDigest,pkg0.packageDigest,'the instant is bound into the digest');
 assert.notEqual((await buildImportPackage(plan0,{at:AT,chunkStatements:6})).packageDigest,pkg0.packageDigest,'the chunk size is bound into the digest');
 assert.ok((await buildImportPackage(plan0,{at:AT,chunkStatements:6})).chunks.length>pkg0.chunks.length);
 assert.ok(pkg0.accounting.budget.maxChunkBytes>0&&pkg0.accounting.budget.maxStatementsPerChunk<=DEFAULT_CHUNK_STATEMENTS);
 await verifyPackage(pkg0,plan0);
 // tamper evidence
 await assert.rejects(verifyPlan({...plan0,plannedFacts:[...plan0.plannedFacts].reverse().slice(1)}),e=>e.code==='plan_digest_mismatch');
 await assert.rejects(buildImportPackage({...plan0,digest:hex('0')},{at:AT}),e=>e.code==='plan_digest_mismatch');
 await assert.rejects(buildImportPackage(plan0,{at:'yesterday'}),e=>e.code==='invalid_at');
 await assert.rejects(buildImportPackage(plan0,{at:AT,chunkStatements:2}),e=>e.code==='invalid_chunk_size');
 // tamper evidence: a package is verified against the plan it must regenerate from; a rehashed substitution is still refused
 const clone=x=>JSON.parse(JSON.stringify(x));
 const rehash=async p=>{for(const c of p.chunks){const {digest:_d,...body}=c;c.digest=await sectionDigest(body);}
  p.packageDigest=await sectionDigest({version:p.version,planDigest:p.planDigest,manifestId:p.manifestId,manifestDigest:p.manifestDigest,at:p.at,chunkStatements:p.chunkStatements,chunks:p.chunks.map(c=>({no:c.no,kind:c.kind,digest:c.digest}))});return p;};
 await assert.rejects(verifyPackage(pkg0),e=>e.code==='plan_required','a package is never verified without its plan');
 const forged=clone(pkg0);forged.chunks[0].statements[1][1][3]='1999-01-01T00:00:00.000Z';
 await assert.rejects(verifyPackage(forged,plan0),e=>e.code==='chunk_digest_mismatch');
 const swapped=clone(pkg0);swapped.chunks.reverse();
 await assert.rejects(verifyPackage(swapped,plan0),e=>e.code==='package_content_mismatch'||e.code==='chunk_digest_mismatch');
 for(const [label,mutate] of [
  ['non-insert statement',p=>{p.chunks[0].statements[1][0]='UPDATE personal_fact SET value=0';}],
  ['INSERT ... ON CONFLICT',p=>{p.chunks[0].statements[1][0]+=' ON CONFLICT DO UPDATE SET value=excluded.value';}],
  ['altered row value',p=>{p.chunks[0].statements[1][1][2]=0.5;}],
  ['altered expected item',p=>{p.chunks[0].items[0].expect.value=0.5;}],
  ['altered accounting',p=>{p.accounting.rows+=1;}],
  ['dropped statement',p=>{p.chunks[0].statements.pop();p.chunks[0].items.pop();}],
  ['guard removed',p=>{p.chunks[0].statements.shift();}],
  ['guard swapped for a weaker statement',p=>{p.chunks[0].statements[0]=['UPDATE personal_guard SET ok=1 WHERE id=1',[]];}],
  ['foreign chunk from another package',p=>{p.chunks[1]={...p.chunks[1],no:1,statements:[...p.chunks[1].statements.slice(0,1),...p.chunks[0].statements.slice(1)]};}],
 ]){
  const evil=clone(pkg0);mutate(evil);await rehash(evil);
  await assert.rejects(verifyPackage(evil,plan0),e=>e.code==='package_content_mismatch'||e.code==='package_invalid','fully rehashed '+label);
 }
 // a package for another plan, or one whose approved pin differs, cannot run
 const otherPlan=await planOf({...await rawLegacy(),claims:[...(await rawLegacy()).claims,claim('film:c','letterboxd','ccc')]},'freeze-902c');
 await assert.rejects(verifyPackage(pkg0,otherPlan),e=>e.code==='package_plan_mismatch');
 await assert.rejects(createImportRun(pkg0,plan0,{}),e=>e.code==='approved_digest_required');
 await assert.rejects(createImportRun(pkg0,plan0,{packageDigest:hex('0')}),e=>e.code==='package_digest_mismatch');
 // a plan whose floors are not materialized is refused whole
 const bad=JSON.parse(JSON.stringify(plan0));bad.floorParity.olderThanFloor=1;const {digest:_d,...rest}=bad;bad.digest=await sectionDigest(rest);
 await assert.rejects(buildImportPackage(bad,{at:AT}),e=>e.code==='floor_parity_nonzero');
 // a floor without a planned fact is refused
 const orphan=JSON.parse(JSON.stringify(plan0));orphan.plannedFloors.push({...orphan.plannedFloors[0],filmId:'film:zz'});{const {digest:_x,...r2}=orphan;orphan.digest=await sectionDigest(r2);}
 await assert.rejects(buildImportPackage(orphan,{at:AT}),e=>e.code==='plan_invalid');
}

// ================= C scratch D1 =================
// a wrapper whose prepared statements remember whether they are writes, so a fault can target the write batch and not a readback batch of the same size
const marked=db=>({prepare:q=>{const st=db.prepare(q);return {bind:(...a)=>{const b=st.bind(...a);b.__write=/^INSERT/.test(q);return b;},all:()=>st.all(),first:()=>st.first()};},batch:l=>db.batch(l)});
const isWrite=list=>list.some(x=>x.__write);
const runFor=(pkg=pkg0,plan=plan0)=>createImportRun(pkg,plan,{packageDigest:pkg.packageDigest});
const apply=async(db,pkg=pkg0,plan=plan0)=>(await runFor(pkg,plan)).runAll(db);
const TABLES5=['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage'];
const countOf=(file,t)=>rows(file,`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
{
 const {file,db,env}=scratch();
 // dormant: schema present, stage unopened -> the typed reader answers unavailable and exposes no row
 const dormant=(await readFilms(env,['film:a']))[0];
 assert.equal(dormant.coverage.state,'unavailable');
 const receipts=await apply(db);
 assert.ok(receipts.every(r=>r.outcome==='applied'));
 const check=await verifyImported(db,pkg0,{pageSize:2});
 assert.equal(check.complete,true);assert.equal(check.applied,pkg0.chunks.length);
 assert.deepEqual(check.extraRows,{});
 assert.equal(check.parity.checked,plan0.plannedFloors.length,'floor parity covers every floor row across keyset pages');assert.equal(check.parity.checked,check.parity.expected);
 const counts=Object.fromEntries(TABLES5.map(t=>[t,countOf(file,t)]));
 assert.deepEqual(counts,{personal_fact:plan0.plannedFacts.length,personal_floor:plan0.plannedFloors.length,personal_rating_history:plan0.plannedHistory.length,
  personal_source_observation:plan0.sourceObservations.length+pkg0.accounting.counts.settledEvidence,personal_lineage:plan0.lineage.length});
 const parity=await floorParity(env);
 assert.equal(parity.missing,0);assert.equal(parity.older,0);assert.equal(parity.checked,plan0.plannedFloors.length);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_rating_history WHERE entry_kind='rolled_back'")[0].n,plan0.plannedHistory.filter(h=>h.kind==='rolled_back').length);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_source_observation WHERE status IN ('pending','conflict')")[0].n,plan0.sourceObservations.length);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_fact WHERE film_id='film:g'")[0].n,0,'a contradictory source record writes no fact');
 assert.equal(countOf(file,'personal_stage'),0);
 assert.equal(rows(file,'SELECT generation FROM ratings_domain_authority')[0].generation,0);
 assert.equal((await readFilms(env,['film:a']))[0].coverage.state,'unavailable');
 // replay: every chunk is classified applied and nothing is rewritten
 const replay=await apply(db);
 assert.ok(replay.every(r=>r.outcome==='already_applied'));
 assert.equal((await verifyImported(db,pkg0)).complete,true);
 // an extra row in any package table is detected by the whole-package acceptance
 sql(file,"INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-extra','film:a','x','2026-12-10T00:00:00.000Z')");
 const extra=await verifyImported(db,pkg0);
 assert.equal(extra.complete,false);assert.equal(extra.extraRows.personal_lineage,1);
}
{ // settlements: an open observation attributed later is accepted ONLY through an authoritative trusted, non-conflicting claim of the claimed id
 const open=plan0.sourceObservations.find(o=>o.status==='pending');
 const where=`source_key='${open.sourceKey}' AND kind='${open.kind}' AND observation_id='${open.observationId}'`;
 const fresh=async()=>{const w=scratch({films:[...FILMS,'film:c']});await apply(w.db);return w;};
 { // legitimate: the claim exists and is trusted
  const {file,db}=await fresh();
  sql(file,`INSERT INTO film_external_id VALUES ('film:c','${open.claimedScheme}','${open.claimedValue}',1,0,NULL);UPDATE personal_source_observation SET status='attributed',film_id='film:c' WHERE ${where}`);
  const r=await verifyImported(db,pkg0);assert.equal(r.complete,true);assert.equal(r.settled,1);
 }
 for(const [label,setup] of [
  ['no claim at all (wrong Film)',`UPDATE personal_source_observation SET status='attributed',film_id='film:a' WHERE ${where}`],
  ['a claim of another Film',`INSERT INTO film_external_id VALUES ('film:b','${open.claimedScheme}','${open.claimedValue}',1,0,NULL);UPDATE personal_source_observation SET status='attributed',film_id='film:c' WHERE ${where}`],
  ['an untrusted claim',`INSERT INTO film_external_id VALUES ('film:c','${open.claimedScheme}','${open.claimedValue}',0,0,NULL);UPDATE personal_source_observation SET status='attributed',film_id='film:c' WHERE ${where}`],
  ['a conflicting claim',`INSERT INTO film_external_id VALUES ('film:c','${open.claimedScheme}','${open.claimedValue}',0,1,NULL);UPDATE personal_source_observation SET status='attributed',film_id='film:c' WHERE ${where}`],
  ['status changed without a Film',`UPDATE personal_source_observation SET status='excluded',reason='x' WHERE ${where}`],
  ['reason rewritten',`UPDATE personal_source_observation SET reason='manual' WHERE ${where}`],
  ['payload value changed',`UPDATE personal_source_observation SET value=value+0.5 WHERE ${where}`],
 ]){
  const {file,db}=await fresh();sql(file,setup);
  const r=await verifyImported(db,pkg0);
  assert.equal(r.complete,false,label);assert.ok(r.bad.some(x=>x.state==='conflict'),label);
 }
 // a wrong-Film attribution of a row that was imported as `attributed` evidence is also a conflict
 const evidence=pkg0.chunks.flatMap(c=>c.items).find(i=>i.table==='personal_source_observation'&&i.expect.status==='attributed');
 const {file,db}=await fresh();
 sql(file,`UPDATE personal_source_observation SET film_id='film:c' WHERE source_key='${evidence.key.source_key}' AND kind='${evidence.key.kind}' AND observation_id='${evidence.key.observation_id}'`);
 assert.equal((await verifyImported(db,pkg0)).complete,false);
}
{ // floor parity over MORE than one default page (600 floors), over the real table
 const ids=Array.from({length:600},(_,i)=>'film:p'+String(i).padStart(4,'0'));
 const {file,db}=scratch({films:ids});
 sql(file,ids.map(id=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${id}','rating',4,'${T(2)}','owner','k','${hex('1')}',1,'${AT}');INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_key,observation_id,updated_at) VALUES ('${id}','rating',4,'${T(2)}','owner','k','${hex('1')}','${AT}');`).join('\n'));
 const r=await verifyImported(db,{chunks:[],accounting:{counts:{floors:600}}});
 assert.equal(r.parity.checked,600);assert.equal(r.parity.missingFact,0);assert.equal(r.parity.olderThanFloor,0);
 assert.equal(r.complete,false,'the tables hold rows that no chunk accounts for');assert.equal(r.extraRows.personal_fact,600);
 // an older fact under a floor is found on the SECOND page
 sql(file,`UPDATE personal_fact SET observed_at='${T(1)}' WHERE film_id='film:p0599'`);
 const bad=await verifyImported(db,{chunks:[],accounting:{counts:{floors:600}}});
 assert.equal(bad.parity.olderThanFloor,1);
}
{ // stage guard: an open (or ever-flipped) Stage A refuses every chunk before it writes
 for(const marker of [markerSql('A'),markerSql('A',{state:'closed',generation:2,flip:1}),markerSql('A',{state:'held',generation:2,flip:1})]){
  const {file,db}=scratch();sql(file,marker);
  await assert.rejects((await runFor()).runChunk(db,0));
  assert.equal(countOf(file,'personal_fact'),0);
 }
 const {file,db}=scratch();sql(file,"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','closed',0,NULL,'2026-12-10T00:00:00.000Z')");
 assert.equal((await (await runFor()).runChunk(db,0)).outcome,'applied','a closed, never-flipped marker admits the import');
}
{ // the guard fails closed when the personal_guard singleton row is missing
 const {file,db}=scratch();
 assert.equal(countOf(file,'personal_guard'),1);
 sql(file,'DELETE FROM personal_guard');
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_failed');
 for(const t of TABLES5)assert.equal(countOf(file,t),0,t+' untouched');
 assert.equal(countOf(file,'personal_guard'),0,'the guard never recreates the singleton as passing');
 // and a bare execution of the guard statement itself aborts atomically with the inserts that follow it
 await assert.rejects(db.batch(pkg0.chunks[0].statements.map(([q,params])=>db.prepare(q).bind(...params))));
 assert.equal(countOf(file,'personal_fact'),0);
}
{ // atomic abort: one colliding row aborts the whole batch; nothing from the chunk lands
 const {file,db}=scratch();
 const chunk=pkg0.chunks[0];
 const victim=chunk.items.find(i=>i.table==='personal_fact');
 sql(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('${victim.key.film_id}','${victim.key.kind}',${victim.key.kind==='watched'?0:1},'2026-01-01T00:00:00.000Z','owner',NULL,'k',NULL,'${hex('9')}',NULL,1,'2026-12-10T00:00:00.000Z')`);
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_partial'||e.code==='chunk_conflict');
 assert.equal(countOf(file,'personal_fact'),1,'only the pre-existing row; the chunk wrote nothing');
 assert.equal((await classifyChunk(db,chunk)).state,'conflict');
}
{ // partial: one planned row exists (equal), the rest are absent -> stop, never guess
 const {file,db}=scratch();
 const [statement,params]=pkg0.chunks[0].statements[1];
 let i=0;sql(file,statement.replace(/\?/g,()=>literal(params[i++])));
 assert.equal((await classifyChunk(db,pkg0.chunks[0])).state,'partial');
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_partial');
}
{ // missing Film: nothing is attempted
 const {file,db}=scratch({films:['film:a']});
 const first=pkg0.chunks.findIndex(c=>c.items.some(i=>i.key.film_id==='film:b'));
 const run=await runFor();
 for(let no=0;no<first;no++)await run.runChunk(db,no);
 await assert.rejects(run.runChunk(db,first),e=>e.code==='film_missing');
}
{ // lost reply: the batch commits but the caller sees an error -> classified by readback, never retried blind
 const {file,db}=scratch();
 const m=marked(db);const flaky={prepare:m.prepare,batch:async list=>{const out=await db.batch(list);if(isWrite(list)&&list.length===pkg0.chunks[0].statements.length&&flaky.armed){flaky.armed=false;throw new Error('network: reply lost');}return out;},armed:true};
 const run=await runFor();
 const result=await run.runChunk(flaky,0);
 assert.equal(result.outcome,'applied_after_error');
 assert.equal(countOf(file,'personal_fact'),pkg0.chunks[0].items.filter(i=>i.table==='personal_fact').length);
 const dead={prepare:m.prepare,batch:async list=>{if(isWrite(list)&&list.length===pkg0.chunks[1].statements.length)throw new Error('D1_ERROR: boom');return db.batch(list);}};
 await assert.rejects(run.runChunk(dead,1),e=>e.code==='chunk_failed');
 assert.equal((await classifyChunk(db,pkg0.chunks[1])).state,'absent');
}
{ // execution is bound to the approved package: no chunk object can be supplied, order is enforced, later mutation of the caller's object changes nothing
 const {file,db}=scratch();
 const run=await runFor();
 assert.equal(typeof run.runChunk,'function');
 await assert.rejects(run.runChunk(db,1),e=>e.code==='out_of_order');
 await assert.rejects(run.runChunk(db,-1),e=>e.code==='chunk_out_of_range');
 await assert.rejects(run.runChunk(db,pkg0.chunks.length),e=>e.code==='chunk_out_of_range');
 await assert.rejects(run.runChunk(db,'0'),e=>e.code==='chunk_out_of_range');
 assert.equal(countOf(file,'personal_fact'),0,'nothing ran out of order');
 const mine=JSON.parse(JSON.stringify(pkg0));
 const run2=await createImportRun(mine,plan0,{packageDigest:pkg0.packageDigest});
 mine.chunks[0].statements[1][0]='DELETE FROM personal_fact';mine.chunks[0].statements[1][1]=[];
 await run2.runAll(db);
 assert.equal((await verifyImported(db,pkg0)).complete,true,'the run executes the verified copy, not the caller\'s mutated object');
 // a later chunk applied behind the runner's back while an earlier one is absent: the resume refuses
 const {db:d3}=scratch();
 const stray=pkg0.chunks.length-1;
 await d3.batch(pkg0.chunks[stray].statements.map(([q,params])=>d3.prepare(q).bind(...params)));
 await assert.rejects((await runFor()).resume(d3),e=>e.code==='out_of_order');
}
{ // a disordered suffix or a bad chunk further on is discovered BEFORE the first write: zero writes, not a rejection after writes
 const total=f=>TABLES5.reduce((n,t)=>n+countOf(f,t),0);
 const last=pkg0.chunks.length-1;
 { // an applied chunk behind absent ones
  const {file,db}=scratch();
  await db.batch(pkg0.chunks[last].statements.map(([q,params])=>db.prepare(q).bind(...params)));
  const before=total(file);
  await assert.rejects((await runFor()).resume(db),e=>e.code==='out_of_order');
  await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='out_of_order','a direct chunk run enforces the whole suffix, too');
  await assert.rejects((await runFor()).runAll(db),e=>e.code==='out_of_order');
  assert.equal(total(file),before,'nothing was written by any refused run');
 }
 { // a chunk applied in the middle while chunks 0 and 1 are absent (the review case, chunk 2)
  const {file,db}=scratch();
  await db.batch(pkg0.chunks[2].statements.map(([q,params])=>db.prepare(q).bind(...params)));
  const before=total(file);
  await assert.rejects((await runFor()).resume(db),e=>e.code==='out_of_order');
  assert.equal(total(file),before);
  assert.equal(countOf(file,'personal_fact'),0,'chunk 0 was not written');
 }
 { // a partial or conflicting chunk later in the package stops the run before chunk 0 is written
  const {file,db}=scratch();
  const [statement,params]=pkg0.chunks[last].statements[1];
  let i=0;sql(file,statement.replace(/\?/g,()=>literal(params[i++])));
  const before=total(file);
  await assert.rejects((await runFor()).resume(db),e=>e.code==='chunk_partial');
  assert.equal(total(file),before,'chunk 0 and the others were not written');
 }
 { // directly running chunk 2 with chunk 1 absent
  const {file,db}=scratch();
  const run=await runFor();
  await run.runChunk(db,0);
  const before=total(file);
  await assert.rejects(run.runChunk(db,2),e=>e.code==='out_of_order');
  assert.equal(total(file),before);
 }
}
{ // malformed readbacks are an UNKNOWN state, never absence: refused before any write, and after a commit reported as an unknown outcome
 const total=f=>TABLES5.reduce((n,t)=>n+countOf(f,t),0);
 const corrupt={
  truncated:out=>out.slice(0,-1),
  empty:()=>[],
  failedSlot:out=>out.map((x,i)=>i===0?{...x,success:false}:x),
  missingResults:out=>out.map((x,i)=>i===0?{success:true}:x),
  tooManyRows:out=>out.map((x,i)=>i===0?{...x,results:[{},{}]}:x),
  notAnArray:()=>({}),
 };
 for(const [name,mutate] of Object.entries(corrupt)){
  { // at preflight, before any write
   const {file,db}=scratch();
   const bad={prepare:marked(db).prepare,batch:async list=>{const out=await db.batch(list);return isWrite(list)?out:mutate(out);}};
   await assert.rejects((await runFor()).resume(bad),e=>e.code==='readback_malformed',name);
   await assert.rejects((await runFor()).runChunk(bad,0),e=>e.code==='readback_malformed',name);
   assert.equal(total(file),0,name+': no write on an untrusted readback');
  }
  { // after the commit: the write may have landed, the readback cannot say
   const {file,db}=scratch();
   const m=marked(db);let wrote=false;
   const bad={prepare:m.prepare,batch:async list=>{const out=await db.batch(list);if(isWrite(list)){wrote=true;return out;}return wrote?mutate(out):out;}};
   await assert.rejects((await runFor()).runChunk(bad,0),e=>e.code==='chunk_outcome_unknown',name);
   assert.ok(countOf(file,'personal_fact')>0,name+': the write did land, so the outcome was uncertain, not absent');
  }
 }
 // the whole-package acceptance reads strict counts and parity: a missing or malformed answer is refused, and an empty package cannot pass
 const {db}=scratch();
 await assert.rejects(verifyImported(db,{chunks:[]}),e=>e.code==='package_invalid');
 assert.equal((await verifyImported(db,{chunks:[],accounting:{counts:{floors:0}}})).complete,true,'an empty package on empty tables, with real strict counts');
 assert.equal((await verifyImported(db,{chunks:[],accounting:{counts:{floors:3}}})).complete,false,'the planned floor count must equal the floors read');
 const nullCount={prepare:q=>{const st=db.prepare(q);return /COUNT\(\*\)/.test(q)?{first:async()=>null}:st;},batch:l=>db.batch(l)};
 await assert.rejects(verifyImported(nullCount,{chunks:[],accounting:{counts:{floors:0}}}),e=>e.code==='readback_malformed');
 const nanCount={prepare:q=>{const st=db.prepare(q);return /COUNT\(\*\)/.test(q)?{first:async()=>({n:'0'})}:st;},batch:l=>db.batch(l)};
 await assert.rejects(verifyImported(nanCount,{chunks:[],accounting:{counts:{floors:0}}}),e=>e.code==='readback_malformed');
}
{ // the settlement follows the exclusive-claim contract: a second claim row for the same id (any trust state) refuses the settlement
 const open=plan0.sourceObservations.find(o=>o.status==='pending');
 const {file,db}=scratch({films:[...FILMS,'film:c']});await apply(db);
 sql(file,`INSERT INTO film_external_id VALUES ('film:c','${open.claimedScheme}','${open.claimedValue}',1,0,NULL);INSERT INTO film_external_id VALUES ('film:b','${open.claimedScheme}','${open.claimedValue}',0,0,NULL);UPDATE personal_source_observation SET status='attributed',film_id='film:c' WHERE source_key='${open.sourceKey}' AND kind='${open.kind}' AND observation_id='${open.observationId}'`);
 const r=await verifyImported(db,pkg0);
 assert.equal(r.complete,false);assert.ok(r.bad.some(x=>x.conflicts.some(c=>c.reason==='settlement_without_exclusive_authoritative_claim')));
}
{ // resume after a stop: chunks 0..k applied, the runner picks up from the first absent chunk, the final accounting is complete
 const {db}=scratch();
 const run=await runFor();
 const k=Math.floor(pkg0.chunks.length/2);
 for(let no=0;no<k;no++)await run.runChunk(db,no);
 assert.equal((await verifyImported(db,pkg0)).complete,false);
 const receipts=await run.resume(db);
 assert.equal(receipts.filter(r=>r.outcome==='already_applied').length,k);
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}
{ // a small chunk size gives the same rows and the same final state
 const small=await buildImportPackage(plan0,{at:AT,chunkStatements:8});
 const {db,file}=scratch();await apply(db,small);
 assert.equal((await verifyImported(db,small)).complete,true);
 assert.equal(countOf(file,'personal_fact'),plan0.plannedFacts.length);
 const {db:d2,file:f2}=scratch();await apply(d2);
 const dump=f=>JSON.stringify(TABLES5.map(t=>rows(f,`SELECT * FROM ${t} ORDER BY 1,2,3`)));
 assert.equal(dump(file),dump(f2),'chunking never changes the resulting rows');
}

// ================= D delta =================
{
 const next=async(mutate,id='freeze-902b')=>{const r=await rawLegacy();await mutate(r);return planOf(r,id);};
 const same=await planBaselineDelta(plan0,await planOf(await rawLegacy(),'freeze-902b'));
 assert.equal(same.safeForCatchUp,true);
 assert.deepEqual(same.blockers,[]);
 assert.ok(Object.values(same.rows).every(r=>r.added===0&&r.removed===0&&!r.changed&&!r.regressed&&!r.immutableChanged&&!r.attributionChanged));
 assert.equal(same.readOnly,true);assert.equal(same.liveExecution,false);

 // a concurrent legacy update: film:a is re-rated later by the owner; film:b gains a record; both are plain adds/changes for the G3 catch-up
 const rerated=await next(r=>{
  const key=RECORD_PREFIX+'tmdb-101.json';
  const body=JSON.parse(r.documents.filter(d=>d.key===key).map(d=>d.body).join(''));
  return obs('tmdb-101','rating',5,T(9),'owner').then(o=>{body.rating=o;body.ratingHistory.push({kind:'changed',recordedAt:T(9),value:5,observedAt:T(9),source:'owner',sourceRef:null,observationId:o.observationId,previous:{value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',observationId:body.ratingHistory[0].observationId}});
   r.documents=r.documents.filter(d=>d.key!==key).concat(docRows(key,body,'r2-new'));});
 });
 const d1=await planBaselineDelta(plan0,rerated);
 assert.equal(d1.safeForCatchUp,true);
 assert.deepEqual(d1.detail.facts.changed,['film:a|rating']);assert.equal(d1.detail.history.added.length,1);
 assert.equal(d1.rows.facts.regressed,0);
 // deterministic
 assert.equal((await planBaselineDelta(plan0,rerated)).digest,d1.digest);

 // an effective record rating superseded by a newer one: accepted only while its provenance is retained in the history of the later plan
 const reratedB=await next(async r=>{
  const key=RECORD_PREFIX+'lb-bbb.json';
  const body=JSON.parse(r.documents.filter(d=>d.key===key).map(d=>d.body).join(''));
  const oldId=body.rating.observationId;const o=await obs('lb-bbb','rating',4.5,T(9),'owner');body.rating=o;
  body.ratingHistory.push({kind:'changed',recordedAt:T(9),value:4.5,observedAt:T(9),source:'owner',sourceRef:null,observationId:o.observationId,previous:{value:2.5,observedAt:T(4),source:'owner',observationId:oldId}});
  r.documents=r.documents.filter(d=>d.key!==key).concat(docRows(key,body,'r3-new'));
 });
 const dB=await planBaselineDelta(plan0,reratedB);
 assert.equal(dB.safeForCatchUp,true,JSON.stringify(dB.blockers));
 assert.equal(dB.detail.history.added.length,1,'the superseded effective observation keeps its provenance in the append-only history (its `previous`)');
 assert.deepEqual(dB.detail.facts.changed,['film:b|rating']);

 // a change that moves a fact BACKWARDS (older observation wins in the later freeze) blocks the catch-up
 const older=JSON.parse(JSON.stringify(plan0));
 const fa=older.plannedFacts.find(f=>f.filmId==='film:b'&&f.kind==='rating');
 const base2=JSON.parse(JSON.stringify(plan0));
 fa.observedAt=T(1);fa.observationId=hex('7');
 for(const p of [older]){const {digest:_,...r}=p;p.digest=await sectionDigest(r);}
 const back=await planBaselineDelta(plan0,older);
 assert.equal(back.safeForCatchUp,false);assert.ok(back.blockers.some(b=>b.reason==='moved_backwards'&&b.table==='facts'));
 void base2;

 // a vanished imported row (history or lineage) blocks; so does an altered append-only row
 const dropHistory=JSON.parse(JSON.stringify(plan0));dropHistory.plannedHistory.pop();{const {digest:_,...r}=dropHistory;dropHistory.digest=await sectionDigest(r);}
 const gone=await planBaselineDelta(plan0,dropHistory);
 assert.equal(gone.safeForCatchUp,false);assert.ok(gone.blockers.some(b=>b.table==='history'&&b.reason==='removed_since_baseline'));
 const alter=JSON.parse(JSON.stringify(plan0));alter.plannedHistory[0].recordedAt='2030-01-01T00:00:00.000Z';{const {digest:_,...r}=alter;alter.digest=await sectionDigest(r);}
 const mutated=await planBaselineDelta(plan0,alter);
 assert.equal(mutated.safeForCatchUp,false);assert.ok(mutated.blockers.some(b=>b.reason==='immutable_row_changed'));
 const relin=JSON.parse(JSON.stringify(plan0));relin.lineage[0].filmId='film:other';{const {digest:_,...r}=relin;relin.digest=await sectionDigest(r);}
 assert.equal((await planBaselineDelta(plan0,relin)).safeForCatchUp,false);

 // an open observation attributed by a later freeze (a claim appeared) is a settlement, not a removal
 const settled=await next(r=>{r.claims.push(claim('film:c','letterboxd','ccc'));},'freeze-902c');
 const ds=await planBaselineDelta(plan0,settled);
 assert.equal(ds.detail.sourceObservations.removed.length,0);assert.ok(ds.detail.sourceObservations.promoted.length>=1,'an open observation promoted to the effective fact of its Film is a promotion, not a loss');
 assert.equal(ds.safeForCatchUp,true);
 assert.ok(ds.detail.facts.added.some(k=>k.startsWith('film:c|')));
 { // a verified settlement: the pending observation is attributed to a Film but is not the effective fact (settled evidence, same immutable payload)
  const m=JSON.parse(JSON.stringify(plan0));
  const o=m.sourceObservations.find(x=>x.status==='pending');
  m.sourceObservations=m.sourceObservations.filter(x=>x!==o);
  m.dispositions.push({sourceKey:o.sourceKey,kind:o.kind,observationId:o.observationId,origin:'record',factKey:'lb-ccc',disposition:'attributed',filmId:'film:a',effective:false,payload:{value:o.value,observedAt:o.observedAt,source:o.source,sourceRef:o.sourceRef??null,ingestedAt:o.ingestedAt??null}});
  {const {digest:_,...r}=m;m.digest=await sectionDigest(r);}
  const r=await planBaselineDelta(plan0,m);
  assert.equal(r.detail.sourceObservations.settled.length,1);assert.equal(r.safeForCatchUp,true,JSON.stringify(r.blockers));
 }
 // the full imported source-evidence set is compared, not only the open observations
 const resign=async p=>{const {digest:_,...r}=p;p.digest=await sectionDigest(r);return p;};
 const clone=x=>JSON.parse(JSON.stringify(x));
 const evidenceDispositions=plan=>plan.dispositions.filter(d=>d.disposition==='attributed'&&d.effective===false&&d.origin!=='floor');
 assert.ok(evidenceDispositions(plan0).length>=1,'the fixture holds settled evidence');
 { // a settled evidence row altered under its identity
  const mutated=clone(plan0);evidenceDispositions(mutated)[0].payload.value=0.5;await resign(mutated);
  const r=await planBaselineDelta(plan0,mutated);
  assert.equal(r.safeForCatchUp,false);assert.ok(r.blockers.some(b=>b.table==='sourceObservations'&&b.reason==='immutable_payload_changed'));
 }
 { // a settled evidence row lost
  const lost=clone(plan0);const gone=evidenceDispositions(lost)[0];lost.dispositions=lost.dispositions.filter(d=>d!==gone&&!(d.sourceKey===gone.sourceKey&&d.kind===gone.kind&&d.observationId===gone.observationId));await resign(lost);
  const r=await planBaselineDelta(plan0,lost);
  assert.equal(r.safeForCatchUp,false);assert.ok(r.blockers.some(b=>b.reason==='evidence_removed_since_baseline'));
 }
 { // an open observation whose payload changed under the same id (not a settlement)
  const mutated=clone(plan0);mutated.sourceObservations[0].value=mutated.sourceObservations[0].value===1?2:1;await resign(mutated);
  const r=await planBaselineDelta(plan0,mutated);
  assert.equal(r.safeForCatchUp,false);assert.ok(r.blockers.some(b=>b.table==='sourceObservations'&&b.reason==='immutable_payload_changed'));
 }
 { // an attributed row that changes its Film, or goes back to pending, is a changed attribution, not a settlement
  const mutated=clone(plan0);const target=evidenceDispositions(mutated)[0];target.filmId='film:other';await resign(mutated);
  const r=await planBaselineDelta(plan0,mutated);
  assert.equal(r.safeForCatchUp,false);assert.ok(r.blockers.some(b=>b.reason==='attribution_changed'||b.reason==='superseded_without_evidence'||b.reason==='evidence_removed_since_baseline'));
 }
 { // the SAME observation id with a different payload in a fact or floor is an immutable change, whatever the comparator says
  for(const field of ['plannedFacts','plannedFloors']){
   const mutated=clone(plan0);mutated[field][0].value=mutated[field][0].kind==='watched'?!mutated[field][0].value:(mutated[field][0].value===5?4.5:5);await resign(mutated);
   const r=await planBaselineDelta(plan0,mutated);
   assert.equal(r.safeForCatchUp,false,field);assert.ok(r.blockers.some(b=>b.reason==='immutable_payload_changed'),field);
  }
 }
 { // a superseded effective fact must still be accounted for by the later plan
  const mutated=clone(plan0);const fa=mutated.plannedFacts.find(f=>f.filmId==='film:b'&&f.kind==='rating');
  const oldId=fa.observationId;fa.observationId=hex('8');fa.observedAt=T(30);
  mutated.dispositions=mutated.dispositions.filter(d=>!(d.filmId==='film:b'&&d.kind==='rating'&&d.observationId===oldId));await resign(mutated);
  const r=await planBaselineDelta(plan0,mutated);
  assert.equal(r.safeForCatchUp,false);assert.ok(r.blockers.some(b=>b.reason==='superseded_without_evidence'));
 }
 { // promotion is matched on exact identity and payload and on a justified Film, not on the observation id alone
  const evid=evidenceDispositions(plan0)[0];
  const promote=async(adjust)=>{
   const m=clone(plan0);
   m.dispositions=m.dispositions.filter(d=>!(d.sourceKey===evid.sourceKey&&d.kind===evid.kind&&d.observationId===evid.observationId));
   const fact={filmId:evid.filmId,kind:evid.kind,value:evid.payload.value,observedAt:evid.payload.observedAt,source:evid.payload.source,sourceRef:evid.payload.sourceRef??null,sourceKey:evid.sourceKey,ingestedAt:evid.payload.ingestedAt??null,observationId:evid.observationId,effectiveOn:null};
   const disposition={...evid,effective:true};
   adjust(fact,disposition,m);
   m.plannedFacts=m.plannedFacts.filter(f=>!(f.filmId===fact.filmId&&f.kind===fact.kind)).concat([fact]).sort((a,b)=>(a.filmId+a.kind<b.filmId+b.kind?-1:1));
   m.dispositions.push(disposition);
   await resign(m);return planBaselineDelta(plan0,m);
  };
  const ok=await promote(()=>{});
  assert.ok(ok.detail.sourceObservations.promoted.length===1,'a faithful promotion is accepted: '+JSON.stringify(ok.blockers));
  const wrongFilm=await promote((f,d)=>{f.filmId='film:zz';d.filmId='film:zz';});
  assert.equal(wrongFilm.safeForCatchUp,false);assert.ok(wrongFilm.blockers.some(b=>b.reason==='promotion_mismatch'),'wrong-film promotion');
  const alteredPayload=await promote(f=>{f.value=f.kind==='watched'?!f.value:(f.value===5?4.5:5);});
  assert.equal(alteredPayload.safeForCatchUp,false);assert.ok(alteredPayload.blockers.some(b=>b.reason==='promotion_mismatch'),'same id with an altered payload during promotion');
  const otherSource=await promote(f=>{f.sourceKey='tmdb:999';});
  assert.equal(otherSource.safeForCatchUp,false);assert.ok(otherSource.blockers.some(b=>b.reason==='promotion_mismatch'),'another source identity');
  const otherKind=await promote(f=>{f.kind=f.kind==='rating'?'watched':'rating';f.value=f.kind==='watched'?true:4;});
  assert.equal(otherKind.safeForCatchUp,false);
 }
 { // a superseded effective fact is retained only by the SAME observation, Film, kind and payload
  const fa=plan0.plannedFacts.find(f=>f.filmId==='film:b'&&f.kind==='rating');
  const supersede=async(disposition)=>{
   const m=clone(plan0);const f=m.plannedFacts.find(x=>x.filmId==='film:b'&&x.kind==='rating');
   f.observationId=hex('8');f.observedAt=T(30);
   m.dispositions=m.dispositions.filter(d=>!(d.filmId==='film:b'&&d.kind==='rating'&&d.observationId===fa.observationId));
   if(disposition)m.dispositions.push({sourceKey:fa.sourceKey,kind:'rating',observationId:fa.observationId,origin:'record',factKey:'lb-bbb',disposition:'attributed',effective:false,...disposition});
   await resign(m);return planBaselineDelta(plan0,m);
  };
  const payload={value:fa.value,observedAt:fa.observedAt,source:fa.source,sourceRef:fa.sourceRef??null,ingestedAt:fa.ingestedAt??null};
  assert.equal((await supersede({filmId:'film:b',payload})).safeForCatchUp,true,'the same observation retained with its payload');
  assert.equal((await supersede({filmId:'film:b',payload:{...payload,value:payload.value===5?4.5:5}})).safeForCatchUp,false,'an id match with another payload is not retention');
  assert.equal((await supersede({filmId:'film:zz',payload})).safeForCatchUp,false,'another Film is not retention');
  assert.equal((await supersede({filmId:'film:b',payload,sourceKey:'tmdb:999'})).safeForCatchUp,false,'an observation moved to another source key is not retention');
  assert.equal((await supersede(null)).safeForCatchUp,false);
 }
 // plans must be genuine
 await assert.rejects(planBaselineDelta({...plan0,digest:hex('1')},plan0),e=>e.code==='plan_digest_mismatch');
}

// ================= E offline CLIs and dormancy =================
{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-baseline-import-'));
 try{
  const run=(script,args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
  const printed=run('scripts/personal-baseline-freeze.mjs',['--print-reads']);
  assert.equal(printed.status,0);
  const reads=JSON.parse(printed.stdout);
  assert.equal(reads.readOnly,true);assert.equal(reads.liveExecution,false);
  assert.ok(Object.values(reads.reads).every(r=>isReadOnlyStatement(r.sql)));
  const rawFile=path.join(dir,'raw.json');fs.writeFileSync(rawFile,JSON.stringify(await repin(await rawLegacy())));
  const rawBefore=fs.readFileSync(rawFile,'utf8');
  const frozen=run('scripts/personal-baseline-freeze.mjs',[rawFile,'--id','freeze-902','--at',T(7)]);
  assert.equal(frozen.status,0,frozen.stderr);
  assert.equal(fs.readFileSync(rawFile,'utf8'),rawBefore,'the raw input is never modified');
  const bundleFile=path.join(dir,'bundle.json');fs.writeFileSync(bundleFile,frozen.stdout);
  assert.deepEqual(JSON.parse(frozen.stdout).manifest.documents,(await freeze(await rawLegacy())).manifest.documents);
  const built=run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(built.status,0,built.stderr);
  const cliPkg=JSON.parse(built.stdout);
  assert.equal(cliPkg.planDigest,plan0.digest);
  assert.equal(cliPkg.manifestDigest,await manifestDigest(await freeze(await rawLegacy())));
  await verifyPackage(cliPkg,plan0);
  assert.equal(run('scripts/personal-baseline-package.mjs',[bundleFile]).status,2);
  assert.equal(run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT,'--bogus','1']).status,2);
  assert.equal(run('scripts/personal-baseline-freeze.mjs',[]).status,2);
  const broken=JSON.parse(frozen.stdout);broken.documents.links={};
  fs.writeFileSync(bundleFile,JSON.stringify(broken));
  const refused=run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(refused.status,1);assert.equal(JSON.parse(refused.stderr).error,'manifest_digest_mismatch');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 // dormant: no Worker source, bundle script or other module imports the freeze or import modules
 const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-baseline')&&/personal-baseline-(import|freeze)/.test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(importers,[]);
 assert.ok(!/personal-baseline-(import|freeze)/.test(fs.readFileSync('build.mjs','utf8')));
}

// ================= F operator seam (scratch D1, injected binding; no network) =================
{
 const op=await import('../scripts/personal-baseline-production.mjs');
 const PIN=op.manifestSha256();
 const argv=(...a)=>['node','op',...a];
 const exec=(deps,...a)=>op.runPersonalBaselineProduction({argv:argv(...a),deps,env:{}});
 // offline pins: the operator's own bytes and the closure of its imports, including the shared adapter and the two Personal modules
 const pins=await exec(null);
 assert.equal(pins.exit,0);assert.equal(pins.result.offline,true);assert.equal(pins.result.manifestSha256,PIN);
 for(const dep of ['scripts/personal-baseline-production.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','src/personal-baseline-import.js','src/personal-baseline-freeze.js','src/personal-baseline.js'])assert.ok(pins.result.dependencies.some(l=>l.startsWith(dep+' ')),'pinned '+dep);
 // arguments: exact shapes only
 const stops=['--status','--status --target other','--freeze --target iptv --out x --manifest-sha256 '+PIN,'--freeze --target iptv --out x --confirm apply --manifest-sha256 '+PIN,
  '--freeze --target iptv --out x --confirm freeze','--freeze --target iptv --out x --confirm freeze --manifest-sha256 abc','--import-apply --target iptv --bundle b --package p --package-digest '+hex('1')+' --manifest-sha256 '+PIN,
  '--import-check --target iptv --bundle b --package p --manifest-sha256 '+PIN,'--import-check --target iptv --bundle b --package p --package-digest '+hex('1')+' --manifest-sha256 '+PIN+' --confirm apply',
  '--import-apply --target iptv --bundle b --package p --package-digest '+hex('1')+' --manifest-sha256 '+PIN+' --confirm apply --stop-after 0','--status --freeze','--bogus 1'];
 for(const line of stops){const r=await exec(null,...line.split(' '));assert.ok(r.exit===2,'refused: '+line+' -> '+r.result.reason);assert.equal(r.result.writes,false);}
 // a production run without credentials refuses before any request
 assert.equal((await exec(null,'--status','--target','iptv')).result.reason,'configuration');

 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'personal-op-'));
 try{
  const legacy=await rawLegacy();
  const at73=x=>{sql(x.file,'UPDATE schema_contract SET version=73 WHERE id=1');return x;};
  const w=at73(scratch());loadLegacy(w.file,legacy);
  const inner=w.db;
  // status is read-only and reports the Personal state
  const status=await exec({binding:inner},'--status','--target','iptv');
  assert.equal(status.exit,0);assert.ok(status.result.facts.schemaVersion>=73);assert.equal(status.result.facts.counts.personal_fact,0);assert.equal(status.result.writeState,'none');
  // the read-only binding refuses writes and batches by construction
  const ro=op.guardedBinding(inner,{writable:false});
  assert.throws(()=>ro.prepare("INSERT INTO personal_guard (id,ok) VALUES (1,1)"),e=>e.reason==='not_read_only');
  await assert.rejects(ro.batch([]),e=>e.reason==='not_read_only');
  await assert.rejects(ro.batch([{text:"INSERT INTO personal_guard (id,ok) VALUES (1,1)"}]),e=>e.reason==='not_read_only');
  assert.throws(()=>ro.prepare('SELECT 1; DROP TABLE personal_fact'),e=>e.reason==='not_read_only');
  // a malformed read answer is an error, never an empty table
  await assert.rejects(op.guardedBinding({prepare:()=>({bind:()=>({all:async()=>({}),first:async()=>null})}),batch:async()=>{}},{writable:false}).prepare('SELECT 1').bind().all(),e=>e.reason==='unknown_state');
  // freeze: needs the exact pin and a fresh output path; a batch is never sent
  const out=path.join(dir,'raw.json');
  let batches=0;const counting={prepare:q=>inner.prepare(q),batch:async l=>{if(l.some(x=>!/^\s*SELECT/i.test(x.text)))batches++;return inner.batch(l);}};
  assert.equal((await exec({binding:counting},'--freeze','--target','iptv','--out',out,'--confirm','freeze','--manifest-sha256',hex('0'))).result.reason,'pin_mismatch');
  assert.ok(!fs.existsSync(out));
  const frozen=await exec({binding:counting},'--freeze','--target','iptv','--out',out,'--confirm','freeze','--manifest-sha256',PIN);
  assert.equal(frozen.exit,0,JSON.stringify(frozen.result));assert.equal(frozen.result.readOnly,true);assert.equal(batches,0);
  assert.equal(frozen.result.rawSha256,createHash('sha256').update(fs.readFileSync(out)).digest('hex'));
  assert.equal((await exec({binding:counting},'--freeze','--target','iptv','--out',out,'--confirm','freeze','--manifest-sha256',PIN)).result.reason,'out_exists');
  // raw -> bundle -> package, as the offline tools do, then the package runs against the plan regenerated from the bundle
  const bundle=await assembleFreezeBundle(JSON.parse(fs.readFileSync(out,'utf8')),{manifestId:'freeze-902',frozenAt:T(7)});
  const plan=await planPersonalBaseline(bundle);
  const pkg=await buildImportPackage(plan,{at:AT,chunkStatements:12,manifestDigest:await manifestDigest(bundle)});
  assert.ok(pkg.chunks.length>=3,'several chunks');
  const bundleFile=path.join(dir,'bundle.json'),pkgFile=path.join(dir,'package.json');
  fs.writeFileSync(bundleFile,JSON.stringify(bundle));fs.writeFileSync(pkgFile,JSON.stringify(pkg));
  const base=['--target','iptv','--bundle',bundleFile,'--package',pkgFile,'--package-digest',pkg.packageDigest,'--manifest-sha256',PIN];
  // check: everything absent, nothing written
  const check0=await exec({binding:counting},'--import-check',...base);
  assert.equal(check0.exit,0,JSON.stringify(check0.result));assert.equal(check0.result.absent,pkg.chunks.length);assert.equal(check0.result.acceptance,null);assert.equal(batches,0);
  // refusals before any write
  assert.equal((await exec({binding:counting},'--import-apply',...base.slice(0,-2),'--manifest-sha256',hex('0'),'--confirm','apply')).result.reason,'pin_mismatch');
  const wrongDigest=[...base];wrongDigest[wrongDigest.indexOf('--package-digest')+1]=hex('0');
  assert.equal((await exec({binding:counting},'--import-apply',...wrongDigest,'--confirm','apply')).result.reason,'package_digest_mismatch');
  const otherBundle=path.join(dir,'other-bundle.json');{const b=JSON.parse(JSON.stringify(bundle));b.manifest.id='other';fs.writeFileSync(otherBundle,JSON.stringify(b));}
  const wrongBundle=[...base];wrongBundle[wrongBundle.indexOf('--bundle')+1]=otherBundle;
  assert.equal((await exec({binding:counting},'--import-apply',...wrongBundle,'--confirm','apply')).result.reason,'manifest_digest_mismatch');
  assert.equal(batches,0);
  // a stage row that is not closed refuses before any write
  const guarded=at73(scratch());loadLegacy(guarded.file,legacy);
  sql(guarded.file,"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-10T00:00:00.000Z')");
  const notClosed=await exec({binding:guarded.db},'--import-apply',...base,'--confirm','apply');
  assert.equal(notClosed.result.reason,'stage_not_closed');assert.equal(notClosed.result.writeState,'none');assert.equal(countOf(guarded.file,'personal_fact'),0);
  // bounded, resumable apply: one chunk, then the rest; each chunk is read back and the stage rows never change
  const first=await exec({binding:counting},'--import-apply',...base,'--confirm','apply','--stop-after','1');
  assert.equal(first.exit,0,JSON.stringify(first.result));assert.equal(first.result.complete,false);assert.equal(first.result.results.length,1);assert.equal(first.result.writeState,'committed');assert.equal(batches,1);
  const midCheck=await exec({binding:counting},'--import-check',...base);
  assert.equal(midCheck.result.applied,1);assert.equal(midCheck.result.absent,pkg.chunks.length-1);
  const rest=await exec({binding:counting},'--import-apply',...base,'--confirm','apply');
  assert.equal(rest.exit,0,JSON.stringify(rest.result));assert.equal(rest.result.complete,true);assert.equal(rest.result.stageDigestUnchanged,true);
  assert.equal(rest.result.results.filter(r=>r.outcome==='already_applied').length,1);assert.equal(rest.result.acceptance.complete,true);assert.deepEqual(rest.result.acceptance.extraRows,{});
  assert.equal(rest.result.acceptance.parity.checked,plan.plannedFloors.length);
  assert.equal(countOf(w.file,'personal_stage'),0);assert.equal(rows(w.file,'SELECT generation FROM ratings_domain_authority')[0].generation,0);
  // replay and independent acceptance
  const replay=await exec({binding:counting},'--import-apply',...base,'--confirm','apply');
  assert.equal(replay.exit,0);assert.ok(replay.result.results.every(r=>r.outcome==='already_applied'));
  const done=await exec({binding:counting},'--import-check',...base);
  assert.equal(done.result.applied,pkg.chunks.length);assert.equal(done.result.acceptance.complete,true);
  // a lost reply / failed write: the first absent chunk is attempted once, the run stops, the state is reported unknown and nothing is retried
  const fresh=at73(scratch());loadLegacy(fresh.file,legacy);
  let attempts=0;
  const failing={prepare:q=>fresh.db.prepare(q),batch:async l=>{if(l.some(x=>/^INSERT INTO personal_(fact|floor)/.test(x.text))){attempts++;throw new Error('connection lost');}return fresh.db.batch(l);}};
  const lost=await exec({binding:failing},'--import-apply',...base,'--confirm','apply');
  assert.equal(lost.exit,3);assert.equal(lost.result.writeState,'unknown');assert.equal(lost.result.retry,false);assert.equal(attempts,1);assert.equal(countOf(fresh.file,'personal_fact'),0);
  assert.equal(lost.result.reason,'chunk_failed');
  // credentials never appear in any result
  {const old=scratch();loadLegacy(old.file,legacy);const r=await exec({binding:old.db},'--import-check',...base);assert.equal(r.result.reason,'schema_not_ready');}
  assert.ok(!JSON.stringify([status,frozen,rest,lost]).includes('Bearer'));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 { // the production path: the shared adapter over a fake HTTP endpoint backed by a scratch D1; identity is checked first and reads are strict
  const {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID}=await import('../scripts/published-epg-production.mjs');
  const w2=scratch();sql(w2.file,'UPDATE schema_contract SET version=73 WHERE id=1');
  const seen=[];
  const fakeFetch=identity=>async(url,init)=>{
   seen.push((init.method||'GET')+' '+new URL(url).pathname.replace(PRODUCTION_DATABASE_ID,'<db>'));
   const reply=body=>({ok:true,status:200,json:async()=>body});
   if(init.method==='GET')return reply({success:true,result:identity});
   const body=JSON.parse(init.body);assert.ok(typeof body.sql==='string'&&/^\s*SELECT/i.test(body.sql),'only SELECTs reach the endpoint');
   return reply({success:true,result:[{success:true,results:w2.db.sql(body.sql.replace(/;\s*$/,'')),meta:{rows_written:0}}]});
  };
  const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'tok-secret'};
  const ok=await op.runPersonalBaselineProduction({argv:argv('--status','--target','iptv'),env,fetchImpl:fakeFetch({uuid:PRODUCTION_DATABASE_ID,name:'iptv'})});
  assert.equal(ok.exit,0,JSON.stringify(ok.result));assert.ok(ok.result.facts.schemaVersion>=73);assert.ok(!JSON.stringify(ok).includes('tok-secret'));
  assert.ok(seen.every(line=>line.startsWith('GET ')||line.startsWith('POST ')));
  const before=seen.length;
  const wrong=await op.runPersonalBaselineProduction({argv:argv('--status','--target','iptv'),env,fetchImpl:fakeFetch({uuid:PRODUCTION_DATABASE_ID,name:'scratch'})});
  assert.equal(wrong.result.reason,'target_identity_mismatch');assert.equal(seen.length,before+1,'only the identity read ran');
  const badAccount=await op.runPersonalBaselineProduction({argv:argv('--status','--target','iptv'),env:{...env,D1_BACKFILL_ACCOUNT_ID:'0'.repeat(32)},fetchImpl:fakeFetch({})});
  assert.equal(badAccount.result.reason,'account_mismatch');
 }

 // dormancy: only the CLI scripts reference the operator; no Worker source, build or other operator imports it
 const refs=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&/personal-baseline-production/.test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(refs,[]);assert.ok(!/personal-baseline-production/.test(fs.readFileSync('build.mjs','utf8')));
}

console.log('personal-baseline-import: ok');
