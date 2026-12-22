import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-878 (Canonical Search S5b, offline preparation): the measurement kit scripts/film-search-measure.mjs.
// No Worker, D1, R2 or connector access: every emitted statement runs on the sqlite stand-in over the real
// migration chain to v60 with a seeded fixture; verification, stop rules and the summary are pure functions
// over fabricated bundles. This file asserts the kit's statements answer on the fixture, that phase W places
// the heaviest seeded Films and the held-link envelope correctly, that phase R coverage/plans/class counts
// read correctly on a populated index, and that every refusal fires. It measures nothing on D1.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {sqliteSync} from './sqlite-session.mjs';

const SCRIPT=path.resolve('scripts/film-search-measure.mjs');
const K=await import(pathToFileURL(SCRIPT).href);
const {SETS,PHASES,CAPS,emitSql,statementsDigest,verify,summarize,phaseOf,percentile,verifyStep}=K;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-search-measure-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{
 if(/^EXPLAIN\b/i.test(text)){
  // sqlite3 -json cannot render EXPLAIN QUERY PLAN and the CLI renders it as a tree by default;
  // `.explain off` switches to the raw id|parent|notused|detail rows.
  const r=sqliteSync(['-list','-noheader','-bail',file],{input:'PRAGMA foreign_keys=ON;\n.explain off\n'+text+';',encoding:'utf8',maxBuffer:1<<26});
  if(r.status!==0)throw new Error(r.stderr+' :: '+text);
  return r.stdout.split('\n').filter(Boolean).map(line=>{const [id,parent,notused,...rest]=line.split('|');return {id:Number(id),parent:Number(parent),notused:Number(notused),detail:rest.join('|')};});
 }
 const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr+' :: '+text);const o=r.stdout.trim();return o?JSON.parse(o):[];
};

// Template: the real migration chain to v60 (the index schema the kit measures).
const template=path.join(root,'template.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=60).sort();
 assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
let n=0;
const copy=()=>{const file=path.join(root,'db-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const SEED=`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:tmdb:1',1,NULL,'T1','2026-12-01T00:00:00.000Z'),('film:tmdb:2',1,NULL,'T2','2026-12-01T00:00:00.000Z'),
 ('film:tmdb:3',1,NULL,'T3','2026-12-01T00:00:00.000Z'),('film:tmdb:4',1,NULL,'T4','2026-12-01T00:00:00.000Z'),
 ('film:tmdb:5',1,NULL,'T5','2026-12-01T00:00:00.000Z'),('film:tmdb:6',1,NULL,'T6','2026-12-01T00:00:00.000Z');
INSERT INTO film_alias (film_id,kind,value) VALUES
 ('film:tmdb:3','alias','Alpha'),('film:tmdb:3','alias','Beta Gamma'),('film:tmdb:3','alias','${'x'.repeat(50)}'),
 ('film:tmdb:4','alias','Delta');
INSERT INTO film_redirect (from_id,to_film_id,at) VALUES
 ('film:tmdb:1','film:tmdb:2','2026-12-01T00:00:00.000Z'),('film:tmdb:2','film:tmdb:3','2026-12-01T00:00:00.000Z'),
 ('film:tmdb:9','film:tmdb:3','2026-12-01T00:00:00.000Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES
 ('film:tmdb:3','tmdb','101',1,0),('film:tmdb:4','tmdb','102',1,1),
 ('film:tmdb:5','tmdb','103',1,0),('film:tmdb:6','tmdb','105',1,0);
INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:3','x'),('film:tmdb:4','x'),('film:tmdb:5','x'),('film:tmdb:6','x');
INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES
 ('film','tmdb_101','{}','film:tmdb:6','verified',1),
 ('film','tmdb_102','{}','film:tmdb:4','verified',1),
 ('film','tmdb_103','{}',NULL,'held',1),
 ('film','tmdb:1','{}','film:tmdb:2','verified',1),
 ('film','tmdb:9','{}',NULL,'held',1),
 ('film','tmdb_tv:777','{}',NULL,'held',1),
 ('film','lidunknown','{}',NULL,'held',1),
 ('film','tmdb_105','{}','film:tmdb:6','verified',1),
 ('person','kp','{}',NULL,'held',1);`;
// Populated index rows for phase R (fixture literals, not the planner): films 1..6 all have a sort row,
// film 5 is the unnamed one; the gram 'alp' has the hottest posting list (films 1, 3 and 4).
const INDEX_SEED=`
INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES
 ('film:tmdb:1','alpha',0),('film:tmdb:2','beta',0),('film:tmdb:3','alpha beta',0),
 ('film:tmdb:4','alpha',0),('film:tmdb:5','',1),('film:tmdb:6','gamma',0);
INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES
 ('name','alpha','film:tmdb:1',0,2),('name','alpha beta','film:tmdb:3',0,1),('name','alpha','film:tmdb:4',0,1),('name','gamma','film:tmdb:6',0,1),
 ('gram','alp','film:tmdb:1',0,2),('gram','alp','film:tmdb:3',0,1),('gram','lph','film:tmdb:3',0,1),('gram','bet','film:tmdb:3',0,1),
 ('gram','alp','film:tmdb:4',0,1),('gram','gam','film:tmdb:6',0,1),
 ('token','alpha','film:tmdb:3',0,1),('token','beta','film:tmdb:3',0,1),('token','alpha','film:tmdb:4',0,1),('token','gamma','film:tmdb:6',0,1);`;
function seeded(index=false){const file=copy();assert.equal(sqlite(file,SEED+(index?INDEX_SEED:'')).status,0);return file;}
const envelope=(file,sql,meta={rows_read:10,duration:1.5,rows_written:0})=>[{success:true,results:rows(file,sql),meta}];
function collect(file,phase){
 const set=SETS[phase];
 return {_statementsDigest:statementsDigest(phase),_capturedAt:'2026-12-07T10:00:00.000Z',...Object.fromEntries(set.order.map(id=>[id,envelope(file,set.statements[id].sql)]))};
}

// 1. The emitted kit: two phases, read-only shapes, caps, pinned digests, frozen registries.
assert.deepEqual(PHASES,['W','R']);
assert.equal(statementsDigest('W'),'be85241fec357dae4cc53712379c2d647a4349e38985f5823bceffa479c2c49e','phase W statements are pinned: a change is a new GO text');
assert.equal(statementsDigest('R'),'fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad','phase R statements are pinned');
for(const phase of PHASES){
 const out=emitSql(phase),set=SETS[phase];
 assert.equal(out.phase,phase);assert.equal(out.readOnly,true);assert.equal(out.notAGo,true);
 assert.match(out.statementsDigest,/^[0-9a-f]{64}$/);
 assert.deepEqual(out.steps.map(step=>step.id),[...set.order]);
 for(const step of out.steps){
  assert.ok(!step.sql.includes(';'),phase+':'+step.id+': one statement');
  assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|VACUUM|REINDEX)\b/i.test(step.sql),phase+':'+step.id+': no write keyword');
  assert.ok(/^(SELECT|WITH RECURSIVE|EXPLAIN QUERY PLAN SELECT)\b/i.test(step.sql),phase+':'+step.id+': read-only shape');
  assert.ok(Number.isInteger(step.rowCap)&&step.rowCap>=1&&step.rowCap<=101,phase+':'+step.id+': a hard row cap');
  assert.ok(step.columns.length>=1&&step.purpose&&/D1 read/.test(step.classification)&&/no write/.test(step.classification),phase+':'+step.id);
  assert.ok(!/\b(payload_json|original_title|synopsis|poster)\b/i.test(step.sql),phase+':'+step.id+': never selects a payload column');
 }
 assert.equal(Object.isFrozen(SETS[phase].statements)&&Object.isFrozen(CAPS),true);
}
assert.throws(()=>emitSql('X'),/unknown phase/);
// Dormancy: the kit is an offline operator file, never bundled, with no live surface in its text.
{
 const text=fs.readFileSync(SCRIPT,'utf8');
 assert.ok(!text.includes('fetch(')&&!text.includes('.prepare(')&&!text.includes('database(')&&!/wrangler/.test(text),'the kit has no network or D1 surface');
 assert.ok(fs.readFileSync(SCRIPT,'utf8').includes("assertReadOnly(sql)")||text.includes('assertReadOnly('),'SELECT statements pass assertReadOnly at build time');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-search-measure'),'the kit is not bundled into the Worker');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('film-search-measure'),'the Worker entry does not name the kit');
}

// 2. Phase W on the seeded fixture: statements answer, verify passes, the summary places the seed.
{
 const file=seeded(false),bundle=collect(file,'W');
 const R=id=>bundle[id][0].results;
 assert.deepEqual(R('schema'),[{version:60}]);
 assert.deepEqual(R('catalog_counts'),[{films:6,redirect_sources:3,alias_rows:4,watchlist_films:4,owner_film_entries:8,owner_held:4,owner_verified:4}]);
 assert.deepEqual(R('alias_heaviest_count')[0],{rank:1,alias_count:3,alias_chars:65,max_alias_len:50});
 assert.deepEqual(R('alias_heaviest_chars')[0],{rank:1,alias_count:3,alias_chars:65,max_alias_len:50});
 assert.equal(R('redirect_heaviest')[0].fanin,2,'film:tmdb:3 receives both the chain and the tmdb:9 redirect');
 // Stored versus recomputed classification of the seeded keys (see SEED): tmdb_101 relinks 6->3,
 // tmdb_102 revokes (conflicting external id), tmdb_103 held-NULL becomes verified to 5 through a
 // trusted external id, tmdb:1 is ambiguous (Film row and redirect target), tmdb:9 held-NULL becomes
 // verified to 3 through the redirect alone, tmdb_tv:777 is never looked up, lidunknown resolves nowhere.
 assert.deepEqual(R('owner_reclassification_counts'),[{film_keys:8,recomputed_verified:4,stored_verified:4,held_to_verified:2,verified_to_held:2,relinked:1,unchanged_verified:1,tv_keys:1,ambiguous_keys:1,unresolved_keys:2}]);
 const rc=R('owner_reclassification_counts')[0];
 assert.equal(rc.recomputed_verified+rc.tv_keys+rc.ambiguous_keys+rc.unresolved_keys,rc.film_keys,'the held buckets partition the keys');
 assert.deepEqual(R('owner_affected_links'),[{changed_links:5,affected_survivors:5,unresolved_changed_links:0,cycle_changed_links:0,depth_limited_links:0}]);
 assert.deepEqual(R('owner_affected_heaviest')[0],{rank:1,alias_count:3,alias_chars:65,max_alias_len:50,fanin:2,stored_verified_rows:0});
 for(const id of SETS.W.order)for(const row of R(id))assert.ok(!('film_id' in row)&&!('identity_link' in row),id+': no identifier in the output rows');
 const verdict=verify(bundle);
 assert.equal(verdict.ok,true,JSON.stringify(verdict.refusals)+JSON.stringify(verdict.stops));
 assert.equal(verdict.phase,'W');
 const out=summarize(bundle);
 assert.equal(out.ok,true);
 assert.equal(out.summary.aliasesPerFilm.films,6);
 assert.equal(out.summary.aliasesPerFilm.p50,0,'four of six Films carry no alias');
 assert.equal(out.summary.heaviestByCount[0].aliasCount,3);
 assert.equal(out.summary.heaviestByCount[0].avgAliasChars,22);
 assert.equal(out.summary.heaviestByCount[0].estStatements,17,'15 base + 3 aliases at the measured 0.5 slope');
 assert.equal(out.summary.redirectFanin.maxFanin,2);
 assert.equal(out.summary.ownerReclassification.counts.held_to_verified,2,'a held NULL-link key becoming verified through a trusted external id is counted, not zero');
 assert.equal(out.summary.ownerReclassification.counts.relinked,1);
 assert.equal(out.summary.ownerReclassification.affectedSurvivors,5);
 assert.equal(out.summary.ownerReclassification.heaviestAffectedSurvivors[0].aliasCount,3);
 assert.equal(out.summary.ownerReclassification.heaviestAffectedSurvivors[0].fanin,2);
}

// 2b. Zero-drift and depth-limited catalogs: an empty affected set is a valid measurement, and a
// walk stopped by the depth guard is reported incomplete instead of exact.
{
 // No-drift: rewrite every stored link/state to the recomputed classification of the same seed, so a
 // recommit changes nothing. owner_affected_heaviest legitimately returns zero rows.
 const file=seeded(false);
 assert.equal(sqlite(file,`
  UPDATE owner_review_entry SET identity_link='film:tmdb:3', identity_state='verified' WHERE kind='film' AND source_key='tmdb_101';
  UPDATE owner_review_entry SET identity_link=NULL, identity_state='held' WHERE kind='film' AND source_key='tmdb_102';
  UPDATE owner_review_entry SET identity_link='film:tmdb:5', identity_state='verified' WHERE kind='film' AND source_key='tmdb_103';
  UPDATE owner_review_entry SET identity_link=NULL, identity_state='held' WHERE kind='film' AND source_key='tmdb:1';
  UPDATE owner_review_entry SET identity_link='film:tmdb:3', identity_state='verified' WHERE kind='film' AND source_key='tmdb:9';`).status,0);
 const bundle=collect(file,'W');
 const R=id=>bundle[id][0].results;
 assert.deepEqual(R('owner_reclassification_counts'),[{film_keys:8,recomputed_verified:4,stored_verified:4,held_to_verified:0,verified_to_held:0,relinked:0,unchanged_verified:4,tv_keys:1,ambiguous_keys:1,unresolved_keys:2}]);
 assert.deepEqual(R('owner_affected_links'),[{changed_links:0,affected_survivors:0,unresolved_changed_links:0,cycle_changed_links:0,depth_limited_links:0}]);
 assert.deepEqual(R('owner_affected_heaviest'),[],'zero affected survivors legitimately return zero rows');
 const verdict=verify(bundle);
 assert.equal(verdict.ok,true,JSON.stringify(verdict.refusals)+JSON.stringify(verdict.stops));
 assert.equal(verifyStep('W','owner_affected_heaviest',bundle.owner_affected_heaviest).decision,'CONTINUE');
 const out=summarize(bundle);
 assert.equal(out.ok,true);
 assert.equal(out.summary.ownerReclassification.affectedSurvivors,0);
 assert.deepEqual(out.summary.ownerReclassification.heaviestAffectedSurvivors,[]);
 assert.match(out.summary.ownerReclassification.affectedSelection,/no affected survivor/);
 assert.equal(out.summary.ownerReclassification.complete,true);
 // Cross-statement consistency is refused in both directions.
 const fakePositive=JSON.parse(JSON.stringify(bundle));
 fakePositive.owner_affected_links[0].results=[{...fakePositive.owner_affected_links[0].results[0],affected_survivors:2}];
 assert.ok(verify(fakePositive).refusals.includes('affected_heaviest_inconsistent:empty_at_positive_survivors'));
 const driftBundle=collect(seeded(false),'W');
 const fakeEmpty=JSON.parse(JSON.stringify(driftBundle));
 fakeEmpty.owner_affected_heaviest[0].results=[];
 assert.ok(verify(fakeEmpty).refusals.includes('affected_heaviest_inconsistent:empty_at_positive_survivors'));
}
{
 // Depth-limited: a changed link whose redirect chain (intermediate Films absent, foreign keys off
 // for this fixture copy only) runs past the walk depth guard before reaching the terminal Film.
 const file=copy();
 const raw=text=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
 const hops=['chainstart',...Array.from({length:83},(_,i)=>'chain:'+i)];
 const redirects=hops.slice(0,-1).map((from,i)=>`('film:${from}','film:${hops[i+1]}','2026-12-01T00:00:00.000Z')`).join(',');
 raw(`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:chain:82',1,'End','2026-12-01T00:00:00.000Z');
 INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ${redirects};
 INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','chainstart','{}',NULL,'held',1);`);
 const bundle=collect(file,'W');
 const R=id=>bundle[id][0].results;
 assert.deepEqual(R('owner_affected_links'),[{changed_links:1,affected_survivors:0,unresolved_changed_links:0,cycle_changed_links:0,depth_limited_links:1}]);
 assert.deepEqual(R('owner_affected_heaviest'),[]);
 const verdict=verify(bundle);
 assert.equal(verdict.ok,true,JSON.stringify(verdict.refusals)+JSON.stringify(verdict.stops));
 const out=summarize(bundle);
 assert.equal(out.ok,true);
 assert.equal(out.summary.ownerReclassification.depthLimitedLinks,1);
 assert.equal(out.summary.ownerReclassification.complete,false,'a depth-limited link makes the affected set incomplete, never exact');
}

// 3. Phase R on the populated fixture: coverage, plans and class counts.
{
 const file=seeded(true),bundle=collect(file,'R');
 const R=id=>bundle[id][0].results;
 assert.deepEqual(R('index_coverage'),[{films:6,sort_rows:6,films_without_sort:0,term_rows:14,name_rows:4,gram_rows:6,token_rows:4,orphan_term_rows:0,orphan_sort_rows:0}]);
 const counts=R('class_counts')[0];
 assert.equal(counts.browse_films,5);assert.equal(counts.unnamed_films,1);assert.equal(counts.watchlist_browse_films,3);
 assert.equal(counts.gram_hot_films,3,'the hottest gram has three Films');
 assert.equal(counts.gram_hot_name_like_films,3);
 assert.equal(counts.gram_rare_films,1);
 assert.ok(counts.exact_name_films>=1&&counts.prefix_name_films>=0&&counts.token_hot_films>=1);
 assert.ok(R('selectivity_count_hot')[0].n>=1&&R('selectivity_count_hot')[0].n<=501);
 const verdict=verify(bundle);
 assert.equal(verdict.ok,true,JSON.stringify(verdict.refusals)+JSON.stringify(verdict.stops));
 assert.equal(verdict.phase,'R');
 const out=summarize(bundle);
 assert.equal(out.ok,true);
 for(const [id,plan] of Object.entries(out.summary.plans)){
  assert.equal(plan.scansTermTable,false,id+': the driver reads an index, never an unindexed term scan');
  assert.equal(plan.driverTempSort,false,id+': the driver itself sorts by its index');
  assert.ok(plan.driverDetail,id+': driver line reported separately from the derivation subquery');
 }
 assert.equal(out.summary.plans.explain_tier1_exact.driverUsesIndex,true);
 assert.ok(out.summary.plans.explain_sort_walk.driverDetail.includes('film_search_sort_order'),'the walk uses the sort-order index');
 assert.ok(out.summary.plans.explain_probe_by_film.driverDetail.includes('film_search_term_by_film'),'the probe uses the by-film index');
 assert.ok(Array.isArray(out.summary.plans.explain_tier1_exact.derivationDetails),'derivation subquery lines are reported apart from the driver');
 assert.equal(out.summary.gramHotSurvival.driverFilms,3);
}

// 4. Refusals and stop rules (fabricated bundles over the good phase-W one).
{
 const good=collect(seeded(false),'W');
 const clone=()=>JSON.parse(JSON.stringify(good));
 const tampered=clone();tampered._statementsDigest='0'.repeat(64);
 assert.ok(verify(tampered).refusals.includes('statements_digest_mismatch'));
 const missing=clone();delete missing.catalog_counts;
 assert.ok(verify(missing).refusals.includes('result_missing:catalog_counts'));
 const plain=clone();plain.schema=[{version:60}];
 assert.ok(verify(plain).refusals.includes('plain_rows_without_meta:schema'));
 const overCap=clone();overCap.schema[0].meta={rows_read:CAPS.rowsReadPerStatement+1,duration:1,rows_written:0};
 assert.ok(verify(overCap).refusals.some(r=>r.startsWith('rows_read_cap:schema')));
 const wrote=clone();wrote.schema[0].meta={rows_read:1,duration:1,rows_written:2};
 assert.ok(verify(wrote).refusals.includes('rows_written_nonzero:schema:2'),'a response that wrote rows is not read-only evidence');
 const noMetaWritten=clone();delete noMetaWritten.schema[0].meta.rows_written;
 assert.ok(verify(noMetaWritten).refusals.includes('meta_missing:schema'),'missing rows_written is refused, not assumed zero');
 // verify-step: the per-statement holdpoint before the next statement is sent.
 {
  const good=clone().schema;
  assert.equal(verifyStep('W','schema',good).decision,'CONTINUE');
  const bad=JSON.parse(JSON.stringify(good));bad[0].meta.rows_written=1;
  const stop=verifyStep('W','schema',bad);
  assert.equal(stop.decision,'STOP');assert.ok(stop.refusals.includes('rows_written_nonzero:schema:1'));
  const v59=JSON.parse(JSON.stringify(good));v59[0].results=[{version:59}];
  const stop59=verifyStep('W','schema',v59);
  assert.equal(stop59.decision,'STOP');assert.ok(stop59.stops.includes('search_index_schema_absent:59'));
  assert.equal(verifyStep('W','nope',good).decision,'STOP');
 }
 const oldSchema=clone();oldSchema.schema[0].results=[{version:59}];
 const oldVerdict=verify(oldSchema);
 assert.equal(oldVerdict.ok,false);assert.ok(oldVerdict.stops.includes('search_index_schema_absent:59'));
 const leaked=clone();leaked.alias_histogram[0].results=[{aliases_cap100:3,films:'film:tmdb:3'}];
 assert.ok(verify(leaked).ok===false);
 const unknown=clone();unknown.extra_statement=[];
 assert.ok(verify(unknown).refusals.some(r=>r.startsWith('unknown_result:')));
 const wrongColumns=clone();wrongColumns.schema[0].results=[{version:60,extra:1}];
 assert.ok(verify(wrongColumns).refusals.includes('columns_mismatch:schema'));
 // Phase R stop rules: a Film without a sort row and an orphan row each stop the consumer measurement.
 const goodR=collect(seeded(true),'R');
 const uncovered=JSON.parse(JSON.stringify(goodR));
 uncovered.index_coverage[0].results=[{...uncovered.index_coverage[0].results[0],films_without_sort:2}];
 assert.ok(verify(uncovered).stops.includes('sort_coverage_incomplete:2'));
 const orphaned=JSON.parse(JSON.stringify(goodR));
 orphaned.index_coverage[0].results=[{...orphaned.index_coverage[0].results[0],orphan_term_rows:3}];
 assert.ok(verify(orphaned).stops.includes('orphan_index_rows:3'));
}
// Percentile arithmetic over a capped histogram.
assert.equal(percentile([{b:0,c:4},{b:1,c:1},{b:100,c:1}],'b','c',0.5),0);
assert.equal(percentile([{b:0,c:4},{b:1,c:1},{b:100,c:1}],'b','c',0.99),100,'the cap bucket reports the cap');
assert.equal(percentile([],'b','c',0.5),null);

// 5. CLI: emit, verify and summarize over files; the input file is never written.
{
 const emit=spawnSync('node',[SCRIPT,'emit-sql','W'],{encoding:'utf8'});
 assert.equal(emit.status,0,emit.stderr);
 const emitted=JSON.parse(emit.stdout);
 assert.equal(emitted.statementsDigest,statementsDigest('W'));
 const bundleFile=path.join(root,'results.json');
 fs.writeFileSync(bundleFile,JSON.stringify(collect(seeded(false),'W')));
 const before=createHash('sha256').update(fs.readFileSync(bundleFile)).digest('hex');
 const cliSum=spawnSync('node',[SCRIPT,'summarize',bundleFile],{encoding:'utf8'});
 assert.equal(cliSum.status,0,cliSum.stderr);
 assert.equal(JSON.parse(cliSum.stdout).ok,true);
 const cliBad=spawnSync('node',[SCRIPT,'verify',path.join(root,'absent.json')],{encoding:'utf8'});
 assert.equal(cliBad.status,1);
 const after=createHash('sha256').update(fs.readFileSync(bundleFile)).digest('hex');
 assert.equal(after,before,'the CLI never writes its input file');
}
console.log('ok film-search-measure');
