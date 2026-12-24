// AIR-1004. The rated-archive step of a Film known by its Letterboxd id only (ADR 0217 lid-only Film, ADR 0262 Letterboxd-first TV Film) after the Personal Stage A flip: the facts are written under the Film
// claim, `letterboxd/facts/links.json` is neither read for the decision nor written, and the ownership and candidate assertions still ride in every fact batch.
// The REAL step (`identityStep`) of the built Worker bundle, scratch SQLite on the active migration chain, synthetic data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash,webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {ALL_ACTIVE} from './personal-g1-numbered.mjs';
import {filmSql,markerSql} from './personal-facts-support.mjs';
import {OPEN_C_SQL,EMPTY_MANIFEST_SQL,installStageC,seedAdmissionDoc,readAdmissionDoc} from './reservation-guard-fixture.mjs';
// The candidate documents are Stage C rows (AIR-1039): seeded and read through the Ratings store.
await installStageC();

const source=fs.readFileSync(workerBundle().index,'utf8')
 .replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'')
 .replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,'');
const context=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,
 console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa,fetch:()=>{throw new Error('no network');}});
vm.runInContext(source,context);
const Candidates=vm.runInContext('LetterboxdRatedCandidates',context),Facts=vm.runInContext('LetterboxdFacts',context),Ratings=vm.runInContext('RatingsD1',context);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-a-lid-only-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const SHA='e'.repeat(64),KEY='letterboxd/imports/'+SHA+'/rated-candidates.json',LINKS='letterboxd/facts/links.json';
const STAMP='2026-11-25T10:00:00.000Z',OBSERVED='2026-11-20T10:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const RULES={eligibleTypes:['video.movie'],idBlockMarker:'<section class="film-ids">'};
const text=value=>"'"+String(value).replace(/'/g,"''")+"'";
const digest=value=>createHash('sha256').update(value).digest('hex');
const documentSql=(key,value)=>{const body=JSON.stringify(value);return 'DELETE FROM ratings_document WHERE key='+text(key)+';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('+[text(key),0,text(body),text(digest(body)),text(STAMP)].join(',')+');';};
const template=path.join(root,'template.sqlite');
{
 const DB=d1Standin(template);for(const name of ALL_ACTIVE)DB.sql(fs.readFileSync('migrations/'+name,'utf8'));
 DB.sql("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+STAMP+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+STAMP+"');"
  +"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=3;UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1;"
  +"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"';"
  +OPEN_C_SQL+EMPTY_MANIFEST_SQL);
}

// The pages of the fixture site: `movie` / `tv` name a TMDB id, `none` proves (under the test rules) that the page names none.
const page=(lid,kind)=>'<html><head><link rel="canonical" href="https://letterboxd.com/film/'+lid.toLowerCase()+'/"><link rel="shortlink" href="https://boxd.it/'+lid+'"><meta property="og:type" content="video.movie"><meta property="og:title" content="Fixture (1999)"><script type="application/ld+json">'
 +JSON.stringify({name:'Fixture',releasedEvent:[{'@type':'PublicationEvent',startDate:'1999'}]})+'</script></head><body class="film"'+(kind==='none'?'><section class="film-ids"></section>':' data-tmdb-type="'+kind+'" data-tmdb-id="900001">')+'</body></html>';
const answer=(status,body,headers={})=>({status,ok:status<300,headers:{get:key=>headers[String(key).toLowerCase()]??null},async text(){return body;}});
const fetchOf=(lid,kind)=>async url=>{
 url=String(url);
 if(url==='https://boxd.it/'+lid)return answer(301,'',{location:'https://letterboxd.com/film/'+lid.toLowerCase()+'/'});
 if(url==='https://letterboxd.com/film/'+lid.toLowerCase()+'/')return answer(200,page(lid,kind));
 if(url.startsWith('https://api.themoviedb.org/3/tv/900001'))return answer(200,JSON.stringify({id:900001,name:'Fixture',original_name:'Fixture',first_air_date:'1999-05-01'}));
 if(url.startsWith('https://api.themoviedb.org/3/movie/900001'))return answer(200,JSON.stringify({id:900001,title:'Fixture',original_title:'Fixture',release_date:'1999-05-01'}));
 return answer(404,'');
};

let counter=0;
async function world({lid,flip=true,linked=false,onBatch=null,onQuery=null}){
 const file=path.join(root,'w'+(counter++)+'.sqlite');fs.copyFileSync(template,file);
 const raw=d1Standin(file),row={code:lid,state:'pending',reason:null,rating:4,observedAt:OBSERVED,name:'Fixture',year:1999,historicalTmdb:null,tmdb:null,chunk:0,registeredAt:OBSERVED,enrichment:null};
 await seedAdmissionDoc(file,KEY,{schemaVersion:1,archiveSha256:SHA,generatedAt:OBSERVED,candidates:{[lid]:row},checkpoint:{cursor:null,stopped:null}});
 raw.sql(documentSql(LINKS,typeof linked==='object'?linked:linked?{['letterboxd:'+lid]:'lb-'+lid}:{'letterboxd:other':'lb-other'}));
 if(flip)raw.sql(markerSql('A'));
 const env={DB:d1Standin(file,{onBatch:onBatch?statements=>onBatch(statements.map(item=>item.text),raw):null,onQuery:onQuery?text=>onQuery(text,raw):null}),RATINGS_DB_REQUIRED:'on',TMDB_API_READ_ACCESS_TOKEN:'fixture',BUCKET:{get:async()=>null,put:async()=>{throw new Error('unexpected R2 write');}}};
 const all=async sql=>(await raw.prepare(sql).all()).results;
 return {env,raw,all,file,
  facts:async()=>(await all('SELECT film_id,kind,value FROM personal_fact ORDER BY film_id,kind')).map(item=>[item.film_id,item.kind,item.value].join(' ')),
  row:async()=>(await Candidates.readDoc(env,KEY)).value.candidates[lid],
  links:async()=>JSON.stringify((await Ratings.readOwned(env,LINKS)).value)};
}
const step=(w,lid,kind)=>Candidates.identityStep(w.env,{sha:SHA,fetchImpl:fetchOf(lid,kind),lidOnlyRules:RULES});
const LID='Aa1',FILM={none:'film:lb:Aa1',tv:'film:tmdb_tv:900001',movie:'film:tmdb:900001'};
const written=id=>[id+' rating 4',id+' watched 1'];

// Every kind of Film, for an id that is in the frozen links document and one that is not. After the flip the step verifies the candidate, the facts are rows and the document is not written.
for(const kind of ['none','tv','movie'])for(const linked of [false,true]){
 const name=JSON.stringify({kind,linked}),w=await world({lid:LID,linked}),frozen=await w.links();
 const out=await step(w,LID,kind);
 assert.equal(out.verified,true,name+JSON.stringify(out));assert.equal(out.filmId,FILM[kind],name);
 assert.deepEqual({...out.rating},{watched:'new',rating:'new'},name);
 assert.equal((await w.row()).state,'verified',name);
 assert.deepEqual(await w.facts(),written(FILM[kind]),name);
 assert.equal(await w.links(),frozen,name+': the links document is frozen');
}
// AIR-1039: before the flip the lid-only and Letterboxd-first TV paths refuse: no fact row, no fact document, the links document untouched and the row not verified.
for(const kind of ['none','tv'])for(const linked of [false,true]){
 const name=JSON.stringify({kind,linked}),w=await world({lid:LID,flip:false,linked}),frozen=await w.links();
 if(kind==='tv')await assert.rejects(step(w,LID,kind),{code:'stage_a_unavailable'},name);
 else{const out=await step(w,LID,kind);assert.equal(out.verified,false,name+JSON.stringify(out));assert.equal((await w.all('SELECT COUNT(*) AS n FROM film_lid_admission'))[0].n,0,name);}
 assert.notEqual((await w.row()).state,'verified',name);
 assert.deepEqual(await w.facts(),[],name);assert.equal(await w.links(),frozen,name);
 assert.equal((await w.all("SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/facts/films/%'"))[0].n,0,name);
}

// A movie Film's rated path is not part of this retirement: before the flip it still verifies and writes its fact document, with no fact row.
for(const linked of [false,true]){
 const name='movie pre-flip '+linked,w=await world({lid:LID,flip:false,linked}),out=await step(w,LID,'movie');
 assert.equal(out.verified,true,name+JSON.stringify(out));assert.equal((await w.row()).state,'verified',name);assert.deepEqual(await w.facts(),[],name);
 assert.equal((await w.all("SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/facts/films/%'"))[0].n,1,name);
}

// A change that lands between the admission and the fact batch. `when` fires once, on the first fact write of the step.
const racing=async(change,options={})=>{let armed=true,held=null;held=await world({lid:LID,...options,onBatch:async(texts,raw)=>{if(armed&&texts.some(text=>/INTO personal_fact /.test(text))){armed=false;await change(raw,held.file);}}});return held;};
// The candidate row is replaced: nothing is written for the row that was read, and the new row is left alone.
{
 const w=await racing(async(raw,file)=>{const doc=await readAdmissionDoc(file,KEY);doc.candidates[LID]={...doc.candidates[LID],rating:2};await seedAdmissionDoc(file,KEY,doc);});
 const out=await step(w,LID,'none');
 assert.equal(out.verified,false);assert.equal(out.reason,'claim_changed',JSON.stringify(out));
 assert.deepEqual(await w.facts(),[]);assert.deepEqual([(await w.row()).state,(await w.row()).rating],['admitting',2]);
}
// Another candidate of the document changes: the snapshot is read again and this row is settled.
{
 const w=await racing(async(raw,file)=>{const doc=await readAdmissionDoc(file,KEY);doc.candidates.Zz9={...doc.candidates[LID],code:'Zz9',state:'removed'};await seedAdmissionDoc(file,KEY,doc);});
 assert.equal((await step(w,LID,'none')).verified,true);assert.deepEqual(await w.facts(),written(FILM.none));
}
// The Film loses the id, or its claim becomes contested: no fact, and the row waits.
for(const [name,sql] of [
 ['moved to another Film',filmSql('film:other')+"UPDATE film_external_id SET film_id='film:other' WHERE scheme='letterboxd' AND value='"+LID+"';"],
 ['contested',"UPDATE film_external_id SET conflicting=1 WHERE scheme='letterboxd' AND value='"+LID+"';"],
]){
 const w=await racing(async raw=>{raw.sql(sql);}),out=await step(w,LID,'none');
 assert.equal(out.verified,false,name);assert.equal(out.reason,'ownership_changed',name+JSON.stringify(out));
 assert.deepEqual(await w.facts(),[],name);assert.equal((await w.row()).state,'admitting',name);
}
// The claim is lost just before the fact writer resolves it: its typed refusal is the same lost ownership.
for(const change of ['DELETE FROM film_external_id',"UPDATE film_external_id SET conflicting=1"]){
 let linked=false,armed=true;
 const w=await world({lid:LID,onBatch:texts=>{if(texts.some(text=>/film_lid_admission WHERE lid=/.test(text)&&/^INSERT INTO film_person_cas/.test(text)))linked=true;},
  onQuery:(text,raw)=>{if(linked&&armed&&/^SELECT film_id AS filmId,trusted,conflicting/.test(text)){armed=false;raw.sql(change+" WHERE scheme='letterboxd' AND value='"+LID+"'");}}});
 const out=await step(w,LID,'none');
 assert.equal(armed,false);assert.equal(out.reason,'ownership_changed',change+JSON.stringify(out));assert.deepEqual(await w.facts(),[]);
}
// The same loss for a TV Film refuses its fact batch too.
{
 const w=await racing(async raw=>{raw.sql(filmSql('film:other')+"UPDATE film_external_id SET film_id='film:other' WHERE scheme='letterboxd' AND value='"+LID+"';");});
 const out=await step(w,LID,'tv');assert.deepEqual([out.verified,out.reason],[false,'deferred'],JSON.stringify(out));assert.deepEqual(await w.facts(),[]);assert.equal((await w.row()).state,'admitting');
}
// An alias the frozen index still holds for the id judges nothing for an admitted TV Film: nobody can correct it any more.
for(const alias of [{['letterboxd:'+LID]:'tmdb-5','tmdb:5':'tmdb-5'},{['letterboxd:'+LID]:'lb-'+LID,'tmdb:5':'lb-'+LID}]){
 const w=await world({lid:LID,linked:alias}),frozen=await w.links(),out=await step(w,LID,'tv');
 assert.equal(out.verified,true,JSON.stringify(out));assert.deepEqual(await w.facts(),written(FILM.tv));assert.equal(await w.links(),frozen);
 // A lid-only admission does not read the frozen index either (ADR 0274): the alias judges nothing and the Film is created.
 const admitted=await world({lid:LID,linked:alias}),kept=await admitted.links(),answer=await step(admitted,LID,'none');
 assert.equal(answer.verified,true,JSON.stringify(answer));assert.deepEqual(await admitted.facts(),written(FILM.none));assert.equal(await admitted.links(),kept);
}
// The id moves to another Film after the admission and before the fact writer resolves it: the facts of this TV Film are not written to that one.
{
 let admitted=false,armed=true;
 const w=await world({lid:LID,onBatch:texts=>{if(texts.some(text=>/INTO film_external_id/.test(text)))admitted=true;},
  onQuery:(text,raw)=>{if(admitted&&armed&&/^SELECT film_id AS filmId,trusted,conflicting/.test(text)){armed=false;raw.sql(filmSql('film:other')+"UPDATE film_external_id SET film_id='film:other' WHERE scheme='letterboxd' AND value='"+LID+"';");}}});
 const out=await step(w,LID,'tv');assert.deepEqual([out.verified,out.reason],[false,'deferred'],JSON.stringify(out));// the row-fenced write is refused and the step defers
 assert.equal(armed,false);assert.deepEqual(await w.facts(),[]);assert.equal((await w.row()).state,'admitting');
}
// Stage C is held between the read and the write: the candidate row can be neither proved nor settled, so nothing is written.
{
 const w=await racing(async raw=>{raw.sql("UPDATE personal_stage SET state='held' WHERE stage='C'");});
 await assert.rejects(step(w,LID,'none'),{code:'ratings_domain_unavailable'});
 assert.deepEqual(await w.facts(),[]);
}
// A recorded Stage A flip that is not open stops the step before any Film or fact (AIR-996: no reader of it falls back to the frozen documents); the row waits.
{
 const w=await world({lid:LID,flip:false});w.raw.sql(markerSql('A',{state:'held'}));
 await assert.rejects(step(w,LID,'none'),{code:'stage_a_unavailable'});
 assert.equal((await w.all('SELECT COUNT(*) AS n FROM film_lid_admission'))[0].n,0);
 assert.deepEqual(await w.facts(),[]);assert.equal((await w.row()).state,'pending');
}
// A refused guard is a typed error in the bundle, not a TypeError.
{
 const w=await world({lid:LID}),Guards=vm.runInContext('PersonalGuards',context);
 w.raw.sql(filmSql('film:x')+"INSERT INTO film_external_id VALUES ('film:x','letterboxd','x1',1,0,NULL);");
 assert.throws(()=>Guards.validateGuardStatements([['DELETE FROM film',[]]]),{code:'invalid_guard'});
 const observation=await Facts.observation({factKey:'lb-x1',fact:'rating',value:4,observedAt:OBSERVED,source:'letterboxd_export',sourceRef:SHA});
 await assert.rejects(Facts.recordObservations(w.env,'lb-x1',{letterboxd:'x1'},[{fact:'rating',observation}],{extra:[['DELETE FROM film',[]]]}),error=>typeof error.code==='string'&&error.name!=='TypeError');
}
console.log('personal-stage-a-lid-only-writer: ok');
