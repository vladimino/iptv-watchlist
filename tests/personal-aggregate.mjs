// AIR-842 (ADR 0246 node I6a): the DORMANT FilmAggregate `personal` exit (`src/personal-aggregate.js`), offline on the REAL migration chain. Two
// harness shapes: the Personal support worlds (chain + staged schema, facts written by the real AIR-836 writer) for the section itself, and one
// aggregate world (chain + OPEN markers + staged schema) proving the live aggregate is unchanged and independent. Synthetic ids only. Covered:
//  A  typed coverage/history: complete-empty is a determinate unknown (never watched=false, never partial), explicit false / explicit none /
//     known values each read as themselves, `consumed` is presentation only, Diary stage closed is `history_migration_pending`
//  B  coverage is typed and never inferred: open pending observation `partial`, open conflict `conflict`, another Film unaffected
//  C  fail closed: held/mismatched/absent stage and absent schema are typed `unavailable` with NO fact exposed
//  D  consistency: one-statement capture, token digest over markers+fact rows+open level, `after()` re-read — a concurrent fact write or a
//     marker move between capture and confirm answers `unavailable`/`generation_moved` for this section only
//  E  bounded point lookup through the aggregate's counted binding (2 statements, SELECT-only), indexed plan, no resolver (the Film's facts are
//     never another Film's), no read-time repair (byte-identical DB); legacy aggregate unchanged and independent; dormancy of the bundle
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {world,before,after,obs,clock,sql,rows,one,plan,claimSql,markerSql,STAMP,STAGED_SQL} from './personal-facts-support.mjs';
import {PREDECESSOR_CHAIN} from './personal-g1-numbered.mjs';
import {writeObservation,recordSourceObservation} from '../src/personal-facts.js';
import {readPersonalAggregate,readPersonalAggregateSection,personalSectionFromRead,PERSONAL_AGGREGATE_SQL,PERSONAL_AGGREGATE_SOURCE} from '../src/personal-aggregate.js';
import {readFilms} from '../src/personal-facts.js';
import {readFilmAggregate,countedDatabase} from '../src/film-aggregate.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';
import {workerBundle} from './worker-bundle.mjs';

const tick=clock();
const KEY='lb-x',SRC='letterboxd:lidA';
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);
const W=(value,at,source,extra)=>obs(KEY,'watched',value,at,source,extra);
const write=(env,filmId,kind,observation)=>writeObservation(env,{filmId,kind,observation,sourceKey:SRC,now:tick});

// ---- A  typed values through the aggregate section shape ----
{
 const w=world({films:['film:empty','film:false','film:none','film:rated','film:seen']});
 sql(w.file,claimSql('film:rated','tmdb','11'));
 await write(w.env,'film:false','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'f'}));
 await write(w.env,'film:none','rating',await R(null,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'n'}));
 await write(w.env,'film:rated','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'rw'}));
 await write(w.env,'film:rated','rating',await R(4.5,'2026-12-01T10:00:00.000Z','letterboxd_diary',{sourceRef:'rr',ingestedAt:'2026-12-02T10:00:00.000Z'}));
 await write(w.env,'film:seen','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'s'}));

 const empty=await readPersonalAggregate(w.env,'film:empty');
 assert.equal(empty.source,PERSONAL_AGGREGATE_SOURCE);
 assert.deepEqual([empty.status,empty.fields,empty.consumed,empty.firstWatchCandidate],[ 'present',{watched:{status:'unknown'},rating:{status:'unknown'}},false,true],
  'complete-empty is a determinate three-valued answer: unknown kinds, a first-watch candidate, never watched=false');
 assert.deepEqual([empty.coverage.state,empty.coverage.token.stageGeneration,empty.diary],['complete',1,{status:'unavailable',reason:'history_migration_pending'}]);
 assert.match(empty.token.digest,/^sha256:[0-9a-f]{64}$/);

 const falsy=await readPersonalAggregate(w.env,'film:false');
 assert.deepEqual([falsy.fields.watched,falsy.fields.rating,falsy.consumed],[{status:'present',value:false},{status:'unknown'},false]);
 const none=await readPersonalAggregate(w.env,'film:none');
 assert.deepEqual([none.fields.rating,none.consumed],[{status:'absent'},false],'an explicit none rating is absent, distinct from unknown');
 const rated=await readPersonalAggregate(w.env,'film:rated');
 assert.deepEqual([rated.fields.watched,rated.fields.rating,rated.consumed,rated.firstWatchCandidate],[{status:'present',value:false},{status:'present',value:4.5},true,false],
  'explicit false plus a known rating keeps both facts; consumed never rewrites watched');
 const seen=await readPersonalAggregate(w.env,'film:seen');
 assert.deepEqual([seen.fields.watched,seen.consumed],[{status:'present',value:true},true]);
 // The section is the typed reader's answer, mapped — not a second derivation: the SAME facts through `readFilm` give the same terms.
 const typed=await readFilms(w.env,['film:empty','film:false','film:none','film:rated','film:seen']);
 for(const [sectionFilm,read] of [['film:empty',typed[0]],['film:false',typed[1]],['film:none',typed[2]],['film:rated',typed[3]],['film:seen',typed[4]]]){
  const section=await readPersonalAggregate(w.env,sectionFilm);
  assert.deepEqual([section.consumed,section.firstWatchCandidate,section.coverage.state],[read.consumed,read.firstWatchCandidate,read.coverage.state],sectionFilm+' agrees with the typed reader');
 }
 // The pure mapping is the I2 seam: same typed read in, same section out, token supplied by the caller.
 const mapped=personalSectionFromRead(typed[3],{stageGeneration:1,digest:'sha256:x'});
 assert.deepEqual([mapped.fields.rating,mapped.consumed],[{status:'present',value:4.5},true]);
}

// ---- B  coverage: partial / conflict, per Film ----
{
 const w=world({films:['film:a','film:b']});
 sql(w.file,claimSql('film:a','letterboxd','lidA'));
 const pending=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'p1'});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observation:pending,claim:{scheme:'letterboxd',value:'lidA'},now:tick});
 await write(w.env,'film:a','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w'}));
 const partial=await readPersonalAggregate(w.env,'film:a');
 assert.deepEqual([partial.status,partial.coverage.state,partial.coverage.reason,partial.firstWatchCandidate,partial.fields.watched],
  ['partial','partial','open_source_observation',false,{status:'present',value:true}],
  'a proven fact still reads under partial coverage, but the Film is never a first-watch candidate');
 assert.equal((await readPersonalAggregate(w.env,'film:b')).coverage.state,'complete','another Film is unaffected');
 const conflicting=await R(2,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'p2'});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observation:conflicting,claim:{scheme:'letterboxd',value:'lidA'},now:tick});
 sql(w.file,"UPDATE personal_source_observation SET status='conflict',reason='two values' WHERE observation_id='"+conflicting.observationId+"'");
 const conflict=await readPersonalAggregate(w.env,'film:a');
 assert.deepEqual([conflict.status,conflict.coverage.state,conflict.coverage.reason],['conflict','conflict','source_conflict']);
}

// ---- C  fail closed ----
{
 const assertUnavailable=async(promise,reason,label)=>{
  const section=await promise;
  assert.deepEqual([section.status,section.reason,section.token,section.tokenStatus],[ 'unavailable',reason,null,'unavailable'],label);
  assert.equal(section.fields,undefined,label+': no fact is exposed from a closed stage');
  assert.deepEqual(section.coverage,{state:'unavailable',reason},label);
 };
 const held=world({films:['film:a']});
 await write(held.env,'film:a','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w'}));
 sql(held.file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 await assertUnavailable(readPersonalAggregate(held.env,'film:a'),'stage_not_open','held stage');
 assert.equal(rows(held.file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,1,'the rows exist; the reader refuses them');
 const moved=world({films:['film:a']});
 sql(moved.file,"UPDATE personal_stage SET generation=5 WHERE stage='A'");
 await assertUnavailable(readPersonalAggregate(moved.env,'film:a'),'marker_generation_mismatch','moved marker');
 const absent=world({films:['film:a'],stageA:false});
 await assertUnavailable(readPersonalAggregate(absent.env,'film:a'),'stage_not_open','absent marker');
 const bare=world({template:before,films:['film:a']});
 await assertUnavailable(readPersonalAggregate({DB:d1Standin(bare.file)},'film:a'),'schema_absent','absent schema');
 // The Diary stage opening completes the history term (the typed reader's rule, through the same capture).
 const withB=world({films:['film:a'],stageB:true});
 assert.deepEqual((await readPersonalAggregate(withB.env,'film:a')).diary,{status:'complete'});
}

// ---- D  consistency token and concurrent writes ----
{
 const w=world({films:['film:a']});
 await write(w.env,'film:a','rating',await R(3,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'r1'}));
 const captured=await readPersonalAggregateSection(w.env.DB,'film:a');
 assert.equal(captured.section.fields.rating.value,3);
 assert.equal(await captured.after(),true,'an unmoved capture confirms');
 const digestBefore=captured.section.token.digest;
 // Concurrent fact write between capture and confirm: the fence refuses, the section is not half-served.
 await write(w.env,'film:a','rating',await R(4,'2026-12-03T10:00:00.000Z','owner',{sourceRef:'r2'}));
 assert.equal(await captured.after(),false,'a concurrent write moves the token');
 const fresh=await readPersonalAggregateSection(w.env.DB,'film:a');
 assert.equal(fresh.section.fields.rating.value,4);
 assert.notEqual(fresh.section.token.digest,digestBefore,'the token names the rows (incl. rev) the answer was built from');
 // A marker move is a move too.
 const cap2=await readPersonalAggregateSection(w.env.DB,'film:a');
 sql(w.file,"UPDATE personal_stage SET generation=9,flip_generation=9 WHERE stage='A'");
 assert.equal(await cap2.after(),false,'a reopened stage generation moves the token');
 // And the one-call convenience: a write landing between capture and confirm (injected at the second read) is generation_moved.
 sql(w.file,"UPDATE personal_stage SET generation=1,flip_generation=1,state='open' WHERE stage='A'");
 await write(w.env,'film:a','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w1'}));
 let factReads=0;
 const raced={DB:d1Standin(w.file,{onQuery:async text=>{
  if(/FROM personal_fact/.test(text)&&++factReads===2){
   sql(w.file,"UPDATE personal_fact SET value=0,rev=rev+1 WHERE film_id='film:a' AND kind='watched'");
  }
 }})};
 const racedSection=await readPersonalAggregate(raced,'film:a');
 assert.deepEqual([racedSection.status,racedSection.reason,racedSection.token],['unavailable','generation_moved',null],'a torn capture+confirm is unavailable, never a mixed answer');
}

// ---- E  bounds, plans, no resolver, no repair, legacy independence, dormancy ----
{
 const w=world({films:['film:a','film:b']});
 await write(w.env,'film:a','rating',await R(5,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'r'}));
 sql(w.file,claimSql('film:b','tmdb','77'));
 // No second resolver: B holds a verified claim and A holds the fact; reading B never returns A's facts via any alias reasoning.
 const bSection=await readPersonalAggregate(w.env,'film:b');
 assert.deepEqual([bSection.fields.rating,bSection.consumed],[{status:'unknown'},false]);
 // Bounded point lookup through the aggregate's counted binding: capture + confirm = 2 statements, SELECT-only (a write would throw).
 const budget=createStatementBudget(40);
 const counted=countedDatabase(w.env.DB,budget);
 const {section,after}=await readPersonalAggregateSection(counted,'film:a');
 assert.equal(section.fields.rating.value,5);
 assert.equal(budget.used,1,'the capture is one counted statement');
 assert.equal(await after(),true);
 assert.equal(budget.used,2,'the confirm is the same one statement again');
 // An exhausted budget is the aggregate's typed `budget_exceeded`, never a torn or generic answer; a malformed film id is refused before any read.
 const dry=await readPersonalAggregateSection(countedDatabase(w.env.DB,createStatementBudget(0)),'film:a');
 assert.deepEqual([dry.section.status,dry.section.reason],['unavailable','budget_exceeded']);
 assert.deepEqual([(await readPersonalAggregate(w.env,'not-a-film')).status,(await readPersonalAggregate(w.env,'not-a-film')).reason],['unavailable','invalid_film_id']);
 // Documented bound on the raw binding too: two reads over the file, byte-identical afterwards (no read-time repair).
 const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
 const fileSha=()=>sha256(fs.readFileSync(w.file));
 const beforeSha=fileSha();
 await readPersonalAggregate(w.env,'film:a');
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n,COALESCE(SUM(rev),0) AS r FROM personal_fact')[0].n,1);
 assert.equal(fileSha(),beforeSha,'a read writes nothing');
 // Query plan of the one statement: primary-key point lookup, no scan of a Personal table.
 const bound=PERSONAL_AGGREGATE_SQL.replace(/\?/g,"'film:a'");
 const steps=plan(w.file,bound);
 const scans=steps.filter(line=>/^SCAN /.test(line)&&!/json_each|CO-ROUTINE|subquery|SCAN CONSTANT/i.test(line));
 assert.deepEqual(scans,[],'no table scan in the aggregate capture -> '+steps.join(' | '));
 assert.match(steps.join(' | '),/SEARCH personal_fact USING (INDEX|PRIMARY KEY|COVERING INDEX) /);
}
{
 // Legacy independence on one aggregate world: the live aggregate still answers `personal` from ratings_view (unchanged), the dormant exit
 // answers from personal_fact (different values), and a closed Stage A makes only the dormant section unavailable.
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air842-aggregate-'));
 process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
 const AT='2026-11-25T10:00:00.000Z',RUN='run-1';
 const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
 const chain=PREDECESSOR_CHAIN;
 const schema=path.join(root,'schema.sqlite');
 const OPEN=[
  "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
  "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
  "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
  "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
  `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}')`,
  `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1 WHERE id=1`,
  "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
 ].join(';\n');
 const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r;};
 sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+STAGED_SQL+'\n'+OPEN);
 const file=path.join(root,'world.sqlite');fs.copyFileSync(schema,file);
 const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
 const putDocument=(key,value)=>{const text=JSON.stringify(value),etag=sha256(text);sqlite(file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)})`);};
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:5',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:5',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','tmdb','5',1,0),('film:tmdb:5','letterboxd','l5',1,0);`);
 putDocument('letterboxd/facts/links.json',{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'});
 putDocument('letterboxd/facts/films/tmdb-5.json',{schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'l5',tmdb:'5'},redirectTo:null,migrating:null});
 sqlite(file,`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_5','tmdb-5',1,4,NULL,1,'${AT}'),('l5','tmdb-5',1,4,NULL,1,'${AT}');`+markerSql('A'));
 const env={DB:d1Standin(file)};
 const tick2=clock();
 await writeObservation(env,{filmId:'film:tmdb:5',kind:'watched',observation:await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'legacy-off'}),sourceKey:SRC,now:tick2});
 await writeObservation(env,{filmId:'film:tmdb:5',kind:'rating',observation:await R(null,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'legacy-none'}),sourceKey:SRC,now:tick2});

 const aggregate=await readFilmAggregate(env,'tmdb_5');
 assert.equal(aggregate.http,200);
 assert.deepEqual([aggregate.body.personal.source,aggregate.body.personal.fields.rating.value,aggregate.body.personal.fields.watched.value],['d1:ratings_view',4,true],
  'the live personal section is unchanged: it still reads ratings_view and ignores personal_fact');
 assert.notEqual(aggregate.body.display.status,'unavailable','display is present in the same answer');
 const dormant=await readPersonalAggregate(env,'film:tmdb:5');
 assert.deepEqual([dormant.source,dormant.fields.watched,dormant.fields.rating],[PERSONAL_AGGREGATE_SOURCE,{status:'present',value:false},{status:'absent'}],
  'the dormant exit reads the relational rows on the same database');
 sql(file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 const heldDormant=await readPersonalAggregate(env,'film:tmdb:5');
 assert.deepEqual([heldDormant.status,heldDormant.reason],['unavailable','stage_not_open']);
 const aggregate2=await readFilmAggregate(env,'tmdb_5');
 assert.equal(aggregate2.http,200);
 assert.equal(aggregate2.body.personal.fields.rating.value,4,'a closed Stage A cannot disturb the legacy sections');
 assert.notEqual(aggregate2.body.display.status,'unavailable','independent sections survive a dormant-exit failure');
}
{
 // AIR-996: the built Worker scopes on the same kind of world, the Stage A flip recorded. No section reads a frozen ratings row or document any more: Personal answers from the relational rows, and the
 // predictions follow the Film's own claims, so a Film the Ratings store never knew is complete, and a held or unreadable Personal stage leaves the predictions alone.
 const {loadBundledFilmScopes,plain}=await import('./film-aggregate-bundle-scope.mjs');
 const {FilmAggregate:Bundled}=loadBundledFilmScopes();
 const DAY='2026-11-25T10:00:00.000Z';
 const {file}=world({films:['film:five','film:many'],stageA:false,ratingsD1:true});
 sql(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;`+claimSql('film:five','tmdb','5')+claimSql('film:five','letterboxd','l5')+claimSql('film:many','tmdb','6')+Array.from({length:12},(_,i)=>claimSql('film:many','letterboxd','m'+i)).join(''));
 const pointer=(id,rating)=>sql(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('${id}',3,'h','f',1,1,${rating},'enrichment/films/${id}/predictions/x.json','${'c'.repeat(64)}','${DAY}','{}')`);
 const read=async(id,{onQuery=null}={})=>{const seen=[];const answer=plain(await Bundled.readFilmAggregate({DB:d1Standin(file,{onQuery:async text=>{seen.push(text);if(onQuery)await onQuery(text);}})},id));return {...answer.body,http:answer.http,frozen:seen.filter(text=>/ratings_view|ratings_document/.test(text)).length};};
 pointer('l5',3.5);
 let got=await read('tmdb_5');
 assert.equal(got.http,200);
 assert.ok(got.frozen>0,'before the flip the document evidence is read');
 assert.deepEqual([got.predictions.status,got.predictions.coverage.status],['partial','incomplete'],'and a Film without a link entry has no complete coverage');
 sql(file,markerSql('A'));
 got=await read('tmdb_5');
 assert.equal(got.frozen,0,'after the flip no statement names a frozen ratings table');
 assert.deepEqual([got.personal.source,got.personal.status],[PERSONAL_AGGREGATE_SOURCE,'present']);
 assert.deepEqual([got.predictions.status,got.predictions.current.map(item=>item.predictedRating),got.predictions.coverage.status,got.predictions.coverage.basis],['present',[3.5],'complete','film_claims']);
 assert.deepEqual([got.history.status,got.history.reason,got.history.href],['limited','history_on_demand','/api/enrichment/history?filmId=film%3Afive'],'the pointer names the canonical survivor');
 // Two current values under two keys of the Film stay a conflict.
 pointer('tmdb_5',2);
 assert.equal((await read('tmdb_5')).predictions.status,'conflict');
 sql(file,"DELETE FROM prediction_pointer");
 got=await read('tmdb_5');
 assert.deepEqual([got.predictions.status,got.predictions.reason],['absent','none'],'no pointer under any claimed key is a proved absence');
 // More aliases than the resolver reads: nothing negative is stated.
 got=await read('tmdb_6');
 assert.deepEqual([got.frozen,got.predictions.status,got.predictions.coverage.status,got.predictions.coverage.reason,got.history.status,got.history.reason,got.history.survivor],[0,'partial','incomplete','discovery_cap','limited','history_on_demand','film:many'],'the history pointer (AIR-651) states nothing and depends on no coverage');
 // A held stage, and a marker that cannot be read, lose the Personal section only.
 pointer('l5',3.5);
 sql(file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 got=await read('tmdb_5');
 assert.deepEqual([got.frozen,got.personal.status,got.personal.reason,got.predictions.status,got.history.status],[0,'unavailable','stage_not_open','present','limited']);
 sql(file,"UPDATE personal_stage SET state='open' WHERE stage='A'");
 got=await read('tmdb_5',{onQuery:text=>{if(/personal_stage/.test(text))throw new Error('D1_ERROR: network');}});
 assert.deepEqual([got.frozen,got.personal.status,got.predictions.status],[0,'unavailable','present']);
}
{
 // Importers: the Personal domain itself, and the Film page sections (AIR-649), which take the statement builder and the pure row function and never the aggregate reader.
 assert.match(fs.readFileSync('src/film-page-sections.js','utf8'),/import \{personalFilmStatement,personalFilmSection\} from '\.\/personal-aggregate\.js'/);
 assert.ok(!fs.readFileSync('src/film-page-sections.js','utf8').includes('readPersonalAggregate'));
 for(const name of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='film-page-sections.js'&&!/^personal-/.test(name))){
  assert.ok(!/personal-aggregate|readPersonalAggregate/.test(fs.readFileSync('src/'+name,'utf8')),name+' does not import the dormant exit');
 }
 for(const file of ['scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!/personal-aggregate|readPersonalAggregate/.test(fs.readFileSync(file,'utf8')),file);
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-aggregate\.js/);
 const WB=workerBundle();
 const bundle=fs.readFileSync(WB.index,'utf8');
 for(const name of ['readPersonalAggregateSection','personalSectionFromRead'])assert.ok(bundle.includes(name),'the Stage A aggregate exit is in the bundle: '+name);
 // The live personal section file is untouched in shape: source still ratings_view.
 const live=fs.readFileSync('src/film-aggregate.js','utf8');
 assert.ok(live.includes("source:'d1:ratings_view'")&&live.includes('FROM ratings_view WHERE alias_id IN'),'the live aggregate personal section still reads ratings_view');
 assert.ok(!live.includes('personal_fact'),'the live aggregate does not read the dormant rows (no dual-read)');
}
console.log('personal-aggregate: ok');
