// AIR-853 (ADR 0248 decisions 6 to 8 and 14; E5a, offline part): the by-film `availability` section of FilmAggregateV1 (src/availability-section.js) against the storage-id section the
// aggregate served before. The previous form is restored in a temporary copy of `src`, so both forms run through the REAL readFilmAggregate and readFilmReadiness on the same database.
// Synthetic fixtures on the full migration chain with the D1 limits that matter to one large statement. Nothing here calls Cloudflare, R2, TMDB or production D1.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readFilmAggregate,countedDatabase,fenceOf} from '../src/film-aggregate.js';
import {readFilmReadiness} from '../src/film-readiness-composition.js';
import {resolveFilmIdentity,createStatementBudget,REQUEST_STATEMENT_BUDGET} from '../src/film-aggregate-resolver.js';
import {availabilitySectionByFilmId} from '../src/availability-section.js';
import {availabilityOfResolution,readAvailabilityByFilm,AVAILABILITY_READ_PER_FILM_MAX} from '../src/availability-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-availability-section-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
const AT='2026-12-06T10:00:00.000Z',NOW=1000000000000,H=3600000,RUN='run-1';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const schema=path.join(root,'schema.sqlite');
sqlite(schema,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE watchlist_authority SET mode='d1' WHERE id=1;
INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}'),('run-2','published','${AT}','${'b'.repeat(64)}','${AT}');
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=5 WHERE id=1`);
let n=0;
const blank=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const film=(file,id,{lids=[],movies=[],runtime=null}={})=>sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
 +[...lids.map(v=>['letterboxd',v]),...movies.map(v=>['tmdb',v])].map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join('')
 +(runtime==null?'':`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(id)},1,2000,${runtime},NULL,NULL,NULL,'[]','{}','${'d'.repeat(64)}',${q(AT)});`));
const redirect=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
const show=(file,filmId,{run=RUN,start=NOW-2*H,end=NOW-H,canon=null,lid=null,tmdb=null,channel='c1',basis='title_year'}={})=>sqlite(file,`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES (${q(run)},${q(filmId)},${q(channel)},${start},${q(end)},'Channel','T',${q(basis)},NULL,${q(lid)},${q(tmdb)},${q(canon)})`);
const refutes=(file,filmId,lid,movie,key)=>sqlite(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(sha(key)),q(filmId),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(movie),"'refutes'","'ratings_diary'","'page_check'",q(sha('root-'+key)),'NULL','NULL',q(AT),"'live'",q('req-'+key),q(AT),'NULL'].join(',')})`);
const retire=(file,filmId,movie,lid)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('retire-${movie}',${q(filmId)},'retire',${q(lid)},${q(movie)},'9','{}',${q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}))},'owner_request','{}',${q(AT)})`);
// Bind limits, compound SELECT terms and expression depth of D1: the combined statement must fit all three.
const LIMITS={maxBinds:100,compoundSelect:5,exprDepth:100};
const envOf=(file,options={})=>({DB:d1Standin(file,{...LIMITS,...options})});
const executed=env=>env.DB.calls.queries+env.DB.calls.statements;

// The section exactly as the aggregate calls it: resolve once, count statements, reserve the after-statement. `between` runs after the first read and before the re-read.
async function section(file,id,{between=null,budget=createStatementBudget(REQUEST_STATEMENT_BUDGET),options={},nowMs=NOW}={}){
 const env=envOf(file,options),resolution=await resolveFilmIdentity(env,id,{budget});
 assert.ok(resolution.filmId,'the fixture Film resolves: '+resolution.reason);
 const before=executed(env),fence=fenceOf(budget,1);
 const out=await availabilitySectionByFilmId(countedDatabase(env.DB,budget),fence,resolution,{nowMs});
 if(between)between();
 const holds=out.after?await out.after():null;
 return {...out.section,holds,statements:executed(env)-before,resolution};
}

// ---- The reference: the storage-id section the aggregate served before the switch (verbatim), put back into a temporary copy of the sources. It exists only here, to compare answers. ----
const PREVIOUS=String.raw`const CURRENT_SHOWS_MAX=50;
const AVAILABILITY_SQL="SELECT (SELECT json_object('rows',COUNT(*),'mode',MAX(mode),'cutover',MAX(cutover),'programmeRunId',MAX(programme_run_id),'generation',MAX(generation)) FROM published_epg_authority WHERE id=1) AS marker,"
 +'(SELECT json_group_array(json_array(film_id,channel_id,channel,start_ms,end_ms,epg_title,basis)) FROM (SELECT film_id,channel_id,channel,start_ms,end_ms,epg_title,basis FROM published_epg_show WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1) AND film_id IN (SELECT value FROM json_each(?)) ORDER BY start_ms,channel_id,film_id LIMIT ?)) AS shows';
async function availabilitySection(db,fence,set){
 const params=[JSON.stringify(set.storageIds),CURRENT_SHOWS_MAX+1];
 const r=await row(db,AVAILABILITY_SQL,params);
 const marker=json(r.marker),shows=list(r.shows);
 if(Number(marker?.rows)!==1||marker.mode!=='d1'||marker.cutover!=='open')return {section:unavailable('published_epg_unavailable')};
 if(!marker.programmeRunId)return {section:unavailable('no_published_generation')};
 const truncated=shows.length>CURRENT_SHOWS_MAX;
 const current=shows.slice(0,CURRENT_SHOWS_MAX).map(s=>({storageId:String(s[0]),channelId:String(s[1]),channel:s[2]??null,startMs:Number(s[3]),endMs:s[4]==null?null:Number(s[4]),epgTitle:s[5]??null,basis:s[6]??null}));
 const token={programmeRunId:marker.programmeRunId,generation:Number(marker.generation),shows:digestOf(shows)};
 const status=truncated||set.overflow?'partial':'present';
 const section={status,source:'published_epg',token,current,...(truncated?{reason:'shows_limit'}:set.overflow?{reason:'budget_exceeded'}:{})};
 // The generation alone does not move when Discovery assigns or revalidates shows of a run (AIR-529): the show rows read are part of the fence.
 const after=async()=>{if(!fence.redeem())return false;const a=await row(db,AVAILABILITY_SQL,params);return digestOf({m:json(a.marker),s:list(a.shows)})===digestOf({m:marker,s:shows});};
 return {section,after};
}
`;
const previous=path.join(root,'src');
fs.cpSync('src',previous,{recursive:true});
fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
{
 let text=fs.readFileSync('src/film-aggregate.js','utf8');
 for(const [from,to] of [['fence=>availabilitySectionByFilmId(db,fence,resolution)','fence=>availabilitySection(db,fence,set)'],['// ---- display (decision 5',PREVIOUS+'// ---- display (decision 5']]){assert.equal(text.split(from).length,2,'one anchor: '+from);text=text.replace(from,()=>to);}
 fs.writeFileSync(path.join(previous,'film-aggregate.js'),text);
}
const before={aggregate:(await import(pathToFileURL(path.join(previous,'film-aggregate.js')))).readFilmAggregate,readiness:(await import(pathToFileURL(path.join(previous,'film-readiness-composition.js')))).readFilmReadiness};
const after={aggregate:readFilmAggregate,readiness:readFilmReadiness};
// Every other byte of the response is the same; of the section only the two added fields and the content of the show digest differ.
const comparable=body=>{const {coverage,lifecycle,...availability}=body.availability;return {...body,availability:{...availability,token:availability.token&&{...availability.token,shows:'digest'}}};};
async function both(file,id){
 const a=envOf(file),b=envOf(file),old=await before.aggregate(a,id),neu=await after.aggregate(b,id);
 return {old,neu,cost:[executed(a),executed(b)]};
}
async function equal(file,id,shows,label){
 const {old,neu,cost}=await both(file,id);
 assert.equal(old.http,200,label);assert.equal(neu.http,200,label);
 assert.equal(old.body.availability.status,'present',label);assert.equal(old.body.availability.current.length,shows,label+': the old section shows the rows');
 assert.deepEqual(comparable(neu.body),comparable(old.body),label+': the same response');
 assert.deepEqual(neu.body.availability.coverage,{status:'known_only',reasons:[]},label);
 assert.equal(cost[1],cost[0],label+': the whole request costs the same number of statements');
 assert.ok(cost[1]<=REQUEST_STATEMENT_BUDGET,label);
 // The served route composes the same sections with the readiness evidence.
 const [ra,rb]=[await before.readiness(envOf(file),id),await after.readiness(envOf(file),id)];
 assert.deepEqual(comparable(rb.body),comparable(ra.body),label+': readiness route');assert.deepEqual(rb.readiness,ra.readiness,label+': readiness');
 return neu.body.availability;
}

// ---- 1. Old and new sections are equal on fully bound data ----
{
 const file=blank();
 film(file,'film:member',{lids:['L1'],runtime:100});show(file,'L1',{canon:'film:member',lid:'L1'});
 film(file,'film:catalog',{movies:['20']});show(file,'tmdb_20',{canon:'film:catalog',tmdb:'20',basis:'discovery'});
 // Both keys, ties on the start, an unknown end, and another Film's rows and another generation beside them.
 film(file,'film:both',{lids:['L3'],movies:['30'],runtime:90});
 show(file,'tmdb_30',{canon:'film:both',tmdb:'30',channel:'c2'});show(file,'L3',{canon:'film:both',lid:'L3',tmdb:'30',channel:'c1'});show(file,'L3',{canon:'film:both',lid:'L3',start:NOW+H,end:null});
 show(file,'L3',{canon:'film:both',lid:'L3',run:'run-2',channel:'c9'});
 film(file,'film:none',{lids:['L4'],movies:['40']});
 for(const [id,count] of [['film:member',1],['L1',1],['film:catalog',1],['tmdb_20',1],['film:both',3],['tmdb_30',3],['L3',3],['film:none',0]])await equal(file,id,count,id);
 // A redirect over one hop and over two: rows bound before the merge keep the old id, the survivor and every ancestor answer the same.
 film(file,'film:hop1');film(file,'film:hop2');redirect(file,'film:hop1','film:both');redirect(file,'film:hop2','film:hop1');
 show(file,'L3',{canon:'film:hop1',lid:'L3',channel:'c4'});show(file,'tmdb_30',{canon:'film:hop2',tmdb:'30',channel:'c5'});
 for(const id of ['film:both','film:hop1','film:hop2'])await equal(file,id,5,id);
 // The section and the standalone by-film reader are one evaluation.
 const standalone=await readAvailabilityByFilm(envOf(file),['film:hop2'],{nowMs:NOW}),own=await section(file,'film:hop2');
 assert.deepEqual(own.current.map(s=>[s.storageId,s.channelId,s.startMs]),standalone.films[0].shows.map(s=>[s.filmId,s.channelId,s.startMs]));
 assert.equal(own.lifecycle.state,standalone.films[0].availability.state);
 assert.deepEqual([own.statements,own.holds],[2,true],'one statement before and one after, and an unchanged database holds');
}

// ---- 2. ADR 0114: state from the known shows, exact edges, canonical runtime ----
{
 const state=async(shows,runtime=null)=>{const file=blank();film(file,'film:a',{lids:['L1'],runtime});shows.forEach(([start,end],i)=>show(file,'L1',{canon:'film:a',lid:'L1',start,end,channel:'c'+i}));return (await section(file,'film:a')).lifecycle;};
 const S=72*H,D=24*H;
 assert.deepEqual(await state([[NOW-2*H,NOW-H]]),{state:'available',label:(await state([[NOW-2*H,NOW]])).label,appearsAt:null,appearsAtKnown:null,appearsAtEstimated:null,archiveUntil:NOW-2*H+S,onAir:false},'archive');
 for(const [shows,expected,why] of [
  [[[NOW-H,NOW]],'available','the end instant itself is ready'],[[[NOW-H,NOW+1]],'soon','one millisecond before the end is on air'],
  [[[NOW-S+1,NOW-S+H]],'available','inside 72 hours'],[[[NOW-S,NOW-S+H]],'unavailable','exactly start + 72 hours is gone'],
  [[[NOW,NOW+H]],'soon','starts now'],[[[NOW+D-1,NOW+D+H]],'soon','inside 24 hours'],[[[NOW+D,NOW+D+H]],'unavailable','exactly 24 hours ahead is outside'],[[],'unavailable','no known show'],
 ])assert.equal((await state(shows)).state,expected,why);
 assert.equal((await state([[NOW-H,NOW+H]])).onAir,true);
 // No EPG end: the runtime of canonical metadata decides, and nothing is invented without one.
 assert.equal((await state([[NOW-100*60000,null]],100)).state,'available','start + runtime reached');
 const live=await state([[NOW-100*60000,null]],101);
 assert.deepEqual([live.state,live.appearsAt,live.appearsAtEstimated],['soon',NOW+60000,true]);
 assert.equal((await state([[NOW-100*60000,null]])).state,'unavailable','no end and no runtime');
 // The runtime is the survivor's, not an ancestor's.
 const file=blank();film(file,'film:a',{lids:['L1'],runtime:100});film(file,'film:old',{runtime:500});redirect(file,'film:old','film:a');show(file,'L1',{canon:'film:old',lid:'L1',start:NOW-101*60000,end:null});
 assert.equal((await section(file,'film:old')).lifecycle.state,'available');
 // The clock is not part of the token: a later instant is not a moved section.
 assert.equal((await section(file,'film:a')).token.shows,(await section(file,'film:a',{nowMs:NOW+H})).token.shows);
}

// ---- 3. Incomplete coverage is `partial` with its reason; no foreign or unproved row is ever shown ----
{
 const one=async(build,id='film:a')=>{const file=blank();film(file,'film:a',{lids:['L1'],movies:['10'],runtime:100});show(file,'L1',{canon:'film:a',lid:'L1',tmdb:'10',channel:'ok'});build(file);return section(file,id);};
 const expect=(out,reasons,channels,reason=reasons[0])=>{
  assert.deepEqual([out.status,out.reason,out.coverage,out.current.map(s=>s.channelId)],['partial',reason,{status:'incomplete',reasons},channels]);
  assert.equal(out.source,'published_epg');assert.ok(out.token.shows.startsWith('sha256:'));assert.equal(out.holds,true);
  assert.ok(!JSON.stringify(out).includes('absent'),'never an absence claim');
 };
 expect(await one(file=>show(file,'L1',{lid:'L1',channel:'late'})),['unbound_rows'],['ok']);
 expect(await one(file=>show(file,'tmdb_10',{tmdb:'10',channel:'late'})),['unbound_rows'],['ok']);
 expect(await one(file=>show(file,'tmdb_77',{canon:'film:a',tmdb:'77',channel:'foreign'})),['stale_binding'],['ok']);
 expect(await one(file=>show(file,'L1',{canon:'film:a',lid:'L1',tmdb:'77',channel:'half'})),['stale_binding'],['ok']);
 expect(await one(file=>show(file,'other',{channel:'bare'})),['reference_less_run'],['ok']);
 // Another Film's unbound row, and an unbound row of another generation, are not this Film's.
 const clean=await one(file=>{show(file,'L9',{lid:'L9',channel:'x'});show(file,'L1',{lid:'L1',run:'run-2'});show(file,'bare',{run:'run-2'});});
 assert.deepEqual([clean.status,clean.coverage.status],['present','known_only']);
 // A movie id retired by the owner is no claim any more: its rows are not shown.
 const retired=await one(file=>{sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','11',1,0)");show(file,'tmdb_11',{canon:'film:a',tmdb:'11',channel:'retired'});retire(file,'film:a','11','L1');});
 expect(retired,['stale_binding'],['ok']);
 // The pair veto: the ledger refutes (lid, movie). The aggregate itself still answers 200; the section shows nothing it cannot prove and says so.
 const vetoed=await one(file=>refutes(file,'film:a','L1','10','veto'));
 assert.deepEqual([vetoed.status,vetoed.coverage.status,vetoed.current],['partial','incomplete',[]]);
 assert.deepEqual([vetoed.reason,vetoed.coverage.reasons],['stale_binding',['stale_binding']],'every row of a vetoed Film is stale');
 // Without a row the reason is the resolver's own.
 const quiet=blank();film(quiet,'film:a',{lids:['L1'],movies:['10']});refutes(quiet,'film:a','L1','10','veto');
 const silent=await section(quiet,'film:a'),direct=(await readAvailabilityByFilm(envOf(quiet),['film:a'],{nowMs:NOW})).films[0];
 assert.equal(silent.status,'partial');assert.deepEqual(silent.coverage.reasons,direct.reasons);assert.ok(direct.reasons.length===1&&direct.reasons[0]!=='stale_binding',String(direct.reasons));
 const reader=blank();film(reader,'film:a',{lids:['L1'],movies:['10']});show(reader,'L1',{canon:'film:a',lid:'L1',tmdb:'10'});refutes(reader,'film:a','L1','10','veto');
 assert.deepEqual((await section(reader,'film:a')).coverage.reasons,(await readAvailabilityByFilm(envOf(reader),['film:a'],{nowMs:NOW})).films[0].reasons,'the held resolution gives the reader\'s own verdict');
 // A conflicting claim never reaches a section: the aggregate answers 409 on both forms.
 const conflict=blank();film(conflict,'film:a',{lids:['L1']});film(conflict,'film:b');sqlite(conflict,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:b','letterboxd','L1',0,1)");
 const pair=await both(conflict,'film:a');assert.equal(pair.old.http,409);assert.deepEqual(pair.neu,pair.old);
 // No authorized Letterboxd or movie id: unknown, and nothing is read.
 const bare=blank();film(bare,'film:a');show(bare,'L1',{canon:'film:a',lid:'L1'});
 const unknown=await section(bare,'film:a');
 assert.deepEqual([unknown.status,unknown.reason,unknown.token,unknown.statements],['unknown','no_authorized_alias',null,0]);
 const bareBoth=await both(bare,'film:a');assert.deepEqual(bareBoth.neu,bareBoth.old);
}

// ---- 4. Caps ----
{
 const file=blank();film(file,'film:a',{lids:['L1']});
 for(let i=0;i<AVAILABILITY_READ_PER_FILM_MAX;i++)show(file,'L1',{canon:'film:a',lid:'L1',start:NOW-10*H+i*60000,channel:'c'+String(i).padStart(2,'0')});
 await equal(file,'film:a',AVAILABILITY_READ_PER_FILM_MAX,'exactly the cap');
 show(file,'L1',{canon:'film:a',lid:'L1',start:NOW,end:null,channel:'over'});
 const {old,neu}=await both(file,'film:a');
 assert.deepEqual([neu.body.availability.status,neu.body.availability.reason,neu.body.availability.current],[old.body.availability.status,old.body.availability.reason,old.body.availability.current],'one row over the cap: the same prefix and the same reason');
 assert.deepEqual([neu.body.availability.reason,neu.body.availability.coverage],['shows_limit',{status:'incomplete',reasons:['cap_exhausted']}]);
 // More aliases than the resolver keeps: partial with the reason the section already had.
 const many=blank();film(many,'film:a',{lids:Array.from({length:9},(_,i)=>'A'+i)});show(many,'A0',{canon:'film:a',lid:'A0'});
 const over=await both(many,'film:a');
 assert.deepEqual([over.old.body.availability.status,over.old.body.availability.reason],['partial','budget_exceeded']);
 assert.deepEqual([over.neu.body.availability.status,over.neu.body.availability.reason,over.neu.body.availability.coverage.reasons.includes('alias_overflow')],['partial','budget_exceeded',true]);
}

// ---- 5. Marker, schema and budget: typed unavailable, never an empty list ----
{
 const base=()=>{const file=blank();film(file,'film:a',{lids:['L1'],movies:['10']});show(file,'L1',{canon:'film:a',lid:'L1'});return file;};
 const gone=out=>[out.status,out.reason,out.token,out.tokenStatus,out.current];
 for(const [sql,reason] of [["UPDATE published_epg_authority SET mode='r2' WHERE id=1",'published_epg_unavailable'],["UPDATE published_epg_authority SET cutover='held' WHERE id=1",'published_epg_unavailable'],["UPDATE published_epg_authority SET programme_run_id=NULL WHERE id=1",'no_published_generation']]){
  const file=base();sqlite(file,sql);
  const {old,neu}=await both(file,'film:a');
  assert.deepEqual(gone(neu.body.availability),['unavailable',reason,null,'unavailable',undefined]);assert.deepEqual(neu.body,old.body,reason);
 }
 const absent=await section(base(),'film:a',{options:{rewrite:sql=>sql.replaceAll('canonical_film_id','no_such_canonical')}});
 assert.deepEqual([absent.status,absent.reason,absent.holds],['unavailable','availability_schema_absent',null]);
 // Any other failure reaches the aggregate's guard: typed, and the other sections survive.
 const broken=await after.aggregate(envOf(base(),{onQuery:text=>{if(text.includes('referenceLess'))throw new Error('D1_ERROR: overloaded');}}),'film:a');
 assert.deepEqual([broken.http,...gone(broken.body.availability)],[200,'unavailable','published_epg_unavailable',null,'unavailable',undefined]);
 assert.equal(broken.body.display.status!==undefined,true);
 // Every request budget: the same section is the first to go without, and no other section changes because of the new one.
 const file=base(),full=envOf(file);await before.aggregate(full,'film:a');
 let starved=0;
 for(let budgetLimit=executed(full)-8;budgetLimit<=executed(full)+2;budgetLimit++){
  const [old,neu]=[await before.aggregate(envOf(file),'film:a',{budgetLimit}),await after.aggregate(envOf(file),'film:a',{budgetLimit})];
  assert.equal(neu.http,old.http,'budget '+budgetLimit);
  if(old.body.availability){assert.deepEqual(comparable(neu.body),comparable(old.body),'budget '+budgetLimit);if(neu.body.availability.reason==='budget_exceeded')starved++;}
 }
 assert.ok(starved>0,'the budget ran out in the section at least once');
}

// ---- 6. The token and the fence (decision 8): every relevant change between the two reads moves the section ----
{
 const world=()=>{const file=blank();film(file,'film:a',{lids:['L1'],movies:['10'],runtime:100});film(file,'film:b',{movies:['20']});film(file,'film:c');show(file,'L1',{canon:'film:a',lid:'L1'});show(file,'tmdb_10',{tmdb:'10',channel:'late'});return file;};
 const moves={
  'late bind':"UPDATE published_epg_show SET canonical_film_id='film:a' WHERE channel_id='late'",
  'correction':"UPDATE published_epg_show SET canonical_film_id='film:b' WHERE channel_id='c1'",
  'new row':`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,source_lid,canonical_film_id) VALUES ('${RUN}','L1','new',1,'L1','film:a')`,
  'new unbound row':`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,source_lid) VALUES ('${RUN}','L1','new',1,'L1')`,
  'reference-less row':`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms) VALUES ('${RUN}','zz','new',1)`,
  'redirect into the Film':`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:c','film:a','${AT}')`,
  'redirect of the Film':`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:a','film:c','${AT}')`,
  'claim added':"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','11',1,0)",
  'claim lost trust':"UPDATE film_external_id SET conflicting=1 WHERE film_id='film:a' AND scheme='tmdb'",
  'competing claim':"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:b','letterboxd','L1',0,1)",
  'runtime':"UPDATE film_metadata SET runtime=101 WHERE film_id='film:a'",
  'generation':"UPDATE published_epg_authority SET programme_run_id='run-2',generation=6 WHERE id=1",
  'generation number only':"UPDATE published_epg_authority SET generation=6 WHERE id=1",
 };
 for(const [name,sql] of Object.entries(moves)){
  const file=world(),out=await section(file,'film:a',{between:()=>sqlite(file,sql)});
  assert.deepEqual([out.status,out.holds],['partial',false],name+' moves the section');
 }
 const retired=world();assert.equal((await section(retired,'film:a',{between:()=>retire(retired,'film:a','10','L1')})).holds,false,'a retirement moves the section');
 const ledger=world();assert.equal((await section(ledger,'film:a',{between:()=>refutes(ledger,'film:a','L1','10','late')})).holds,false,'a ledger row moves the section');
 const other=world();assert.equal((await section(other,'film:a',{between:()=>{show(other,'tmdb_20',{canon:'film:b',tmdb:'20'});show(other,'L1',{run:'run-2',lid:'L1'});}})).holds,true,'another Film and another generation do not');
 // An identity that moved between the resolution and the first section read is never mixed with the rows.
 // `claim added` needs a key the resolution never read; the others change facts under the keys it did read, which only the comparison with the held digest can see.
 for(const change of [file=>sqlite(file,moves['claim added']),file=>sqlite(file,moves['claim lost trust']),file=>retire(file,'film:a','10','L1'),file=>sqlite(file,"UPDATE canonical_revision SET revision=revision+1 WHERE kind='film' AND id='film:a'")]){
  const file=world(),env=envOf(file),budget=createStatementBudget(),resolution=await resolveFilmIdentity(env,'film:a',{budget});
  change(file);
  const mixed=await availabilitySectionByFilmId(countedDatabase(env.DB,budget),fenceOf(budget,1),resolution,{nowMs:NOW});
  assert.deepEqual(mixed,{section:{status:'unavailable',reason:'identity_moved',token:null,tokenStatus:'unavailable'}});
 }
 // Through the aggregate: a generation published during the request withholds the section and only it.
 const run=world();let seen=0;
 const raced=await after.aggregate(envOf(run,{onQuery:text=>{if(text.includes('referenceLess')&&++seen===2)sqlite(run,moves.generation);}}),'film:a');
 assert.deepEqual([seen,raced.http,raced.body.availability.status,raced.body.availability.reason,raced.body.availability.current],[2,200,'unavailable','generation_moved',undefined]);
}

// ---- 7. No storage id is looked up ----
{
 // The rows of the Film carry storage keys no alias of the Film would produce, and a row under the Film's own storage key belongs to another Film.
 const file=blank();film(file,'film:a',{lids:['L1'],movies:['10']});film(file,'film:b',{movies:['20']});
 show(file,'opaque-key',{canon:'film:a',tmdb:'10',channel:'mine'});show(file,'L1',{canon:'film:b',tmdb:'20',channel:'theirs'});
 const out=await section(file,'film:a');
 assert.deepEqual([out.status,out.current.map(s=>[s.storageId,s.channelId])],['present',[['opaque-key','mine']]]);
 const resolution=await resolveFilmIdentity(envOf(file),'film:a'),statement=availabilityOfResolution(resolution);
 assert.ok(!statement.params.some(value=>String(value).includes('tmdb_')),'no storage key is bound');
 assert.ok(!/s\.film_id\s*(=|IN)|film_id IN \(SELECT value FROM json_each\(\?\)\)[^)]*published_epg_show/.test(statement.sql),'no predicate on the storage key of a show row');
 for(const name of ['src/availability-section.js','src/availability-reader.js'])assert.ok(!/storageIds|aliases\(/.test(fs.readFileSync(name,'utf8')),name);
}

// ---- 8. Cost on a production-size table: index seeks only, whatever part of the generation is bound ----
{
 const file=blank(),GENERATIONS=3,ROWS=19172;
 sqlite(file,`BEGIN;CREATE TEMP TABLE n(i INTEGER PRIMARY KEY);WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x WHERE i<${ROWS}) INSERT INTO n SELECT i FROM x;
INSERT INTO film (id,contract_version,updated_at) SELECT 'film:'||i,1,'${AT}' FROM n WHERE i<=7374;INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'film','film:'||i,1,'${AT}' FROM n WHERE i<=7374;
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT 'film:'||i,'tmdb',''||i,1,0 FROM n WHERE i<=7374;INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT 'film:'||i,'letterboxd','L'||i,1,0 FROM n WHERE i<=1936;
${Array.from({length:GENERATIONS},(_,g)=>`INSERT OR IGNORE INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-${g+1}','published','${AT}','${'a'.repeat(64)}','${AT}');
INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_lid,source_tmdb,canonical_film_id) SELECT 'run-${g+1}',CASE WHEN f<=1936 THEN 'L'||f ELSE 'tmdb_'||f END,'c'||(i%400),${NOW}+i*20000,${NOW}+i*20000+5400000,'C','T','b',CASE WHEN f<=1936 THEN 'L'||f END,''||f,'film:'||f FROM (SELECT i,CASE WHEN i<=32 THEN 1 ELSE 2+(i%7373) END AS f FROM n);`).join('\n')}
INSERT INTO film (id,contract_version,updated_at) SELECT 'film:old:'||i,1,'${AT}' FROM n WHERE i<=1500;INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:old:'||i,'film:'||i,'${AT}' FROM n WHERE i<=1500;
COMMIT;`);
 const cost=async id=>{
  const texts=[],out=await section(file,id,{options:{onQuery:text=>{if(text.includes('referenceLess'))texts.push(text);}}});
  assert.equal(texts.length,2);
  const steps=Number(/VM-steps: (\d+)/.exec(sqlite(file,'.stats vmstep\n'+texts[0]+';\n'))?.[1]);assert.ok(steps>0);
  return {out,steps,text:texts[0]};
 };
 const bound=await cost('film:1');
 assert.equal(bound.out.current.length>=32,true);
 // With and without planner statistics: the join order is the statement's, not the planner's guess.
 for(const statistics of [false,true]){
  if(statistics)sqlite(file,'ANALYZE');
  const plan=sqlite(file,'EXPLAIN QUERY PLAN '+bound.text+';').split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(Boolean);
  assert.deepEqual(plan.filter(d=>/^SCAN /.test(d)&&!/json_each|VIRTUAL TABLE|^SCAN CONSTANT ROW|^SCAN \(subquery-\d+\)$|^SCAN (a|anc|anc_ids|capped)$/.test(d)),[],'no table and no index is scanned');
  // A seek on the run alone would walk every unbound row of the generation: each probe must also be keyed on the claim.
  for(const seek of [/published_epg_show_by_film \(canonical_film_id=\? AND programme_run_id=\?\)/,/published_epg_show_unbound_lid \(programme_run_id=\? AND source_lid=\?\)/,/published_epg_show_unbound_tmdb \(programme_run_id=\? AND source_tmdb=\?\)/,/published_epg_show_reference_less \(programme_run_id=\?\)/,/film_redirect_by_target \(to_film_id=\?\)/])assert.ok(plan.some(d=>seek.test(d)),String(seek)+'\n'+plan.join('\n'));
  assert.ok(!plan.some(d=>/published_epg_show/.test(d)&&/\(programme_run_id=\?\)$/.test(d)&&!/reference_less/.test(d)),'no probe is keyed on the run alone');
 }
 sqlite(file,'DELETE FROM sqlite_stat1');
 // D1's planner, unlike this CLI's, drives the walk and the probes from the large table when it may choose, so the statement fixes the order itself.
 for(const order of ['FROM anc a CROSS JOIN film_redirect r ON','c CROSS JOIN published_epg_show s ON','anc_ids a CROSS JOIN published_epg_show s ON'])assert.ok(bound.text.includes(order),order);
 assert.ok(!/(?<!CROSS )JOIN (film_redirect|published_epg_show)\b/.test(bound.text),'no join to a large table is left to the planner');
 // The measured work does not grow with the unbound part of the generation.
 sqlite(file,`UPDATE published_epg_show SET canonical_film_id=NULL WHERE programme_run_id='${RUN}' AND canonical_film_id<>'film:1'`);
 const partly=await cost('film:1');
 assert.equal(partly.out.coverage.status,'known_only');
 assert.ok(partly.steps<=bound.steps*1.2,`steps ${bound.steps} bound, ${partly.steps} with every other row of the generation unbound`);
}

// ---- 9. Wired: the aggregate serves this section and holds no storage-id availability statement ----
{
 const aggregate=fs.readFileSync('src/film-aggregate.js','utf8');
 assert.equal(aggregate.split('availabilitySectionByFilmId(db,fence,resolution)').length,2,'exactly one call');
 assert.ok(!/AVAILABILITY_SQL|function availabilitySection\b|published_epg_show/.test(aggregate),'the replaced path is gone');
 const scopes=fs.readFileSync('scripts/bundle-scope.mjs','utf8');
 assert.ok(scopes.includes('const {availabilitySectionByFilmId}=AvailabilitySection;'),'the bundled aggregate takes the name from the section');
 assert.ok(scopes.indexOf("'AvailabilitySection'")<scopes.indexOf("scopedImports(aggregate,'FilmAggregate'"),'which is scoped before it');
 const source=fs.readFileSync('src/availability-section.js','utf8').replace(/\/\/.*$/gm,'');
 assert.ok(!/\benv\b|process\.|\bflag/i.test(source),'no setting and no flag');
 assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(source),'read-only');
}

// ---- 10. A consumer that wants the shows of a `partial` Film gets them: every bound show stays in `current`. What is withheld is exactly the unbound row, which the previous section listed. ----
{
 const file=blank();film(file,'film:a',{lids:['L1'],movies:['10']});
 show(file,'L1',{canon:'film:a',lid:'L1',channel:'known-1'});show(file,'tmdb_10',{canon:'film:a',tmdb:'10',start:NOW+H,channel:'known-2'});show(file,'L1',{lid:'L1',channel:'unbound'});
 const {old,neu}=await both(file,'film:a');
 assert.deepEqual([neu.body.availability.status,neu.body.availability.reason,neu.body.availability.current.map(s=>s.channelId)],['partial','unbound_rows',['known-1','known-2']]);
 assert.deepEqual([old.body.availability.status,old.body.availability.current.map(s=>s.channelId)],['present',['known-1','unbound','known-2']]);
 const served=await after.readiness(envOf(file),'film:a');
 assert.deepEqual(served.body.availability.current.map(s=>s.channelId),['known-1','known-2'],'the served route keeps the shows of a partial Film');
}
console.log('availability-section: all sections passed');
