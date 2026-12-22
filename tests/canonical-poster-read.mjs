// AIR-816 (ADR 0244 node D8a, live poster switch): the SELECT-only canonical poster readers on the real migration chain.
// Local sqlite only. No production D1/R2, no TMDB. Finds/Film/programme/watchlist paint through the bundled reader; Admin posters, Admin
// health and Monitor read its coverage; the weekly writer and the footer stay off this path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {bundledModules} from '../scripts/film-writer-inventory.mjs';
import {readCanonicalPosters,readPosterCoverage,canonicalPosterCoverage,readLetterboxdPosters,unknownPosterCoverage,displayPoster,posterPredicates,POSTER_READ_STATEMENTS,POSTER_READ_MAX_FILMS} from '../src/canonical-poster-read.js';
import {typedAbsentFields,typedPosterAbsence} from '../src/canonical-typed-absence.js';
import {canonicalPosterVerdict} from '../src/canonical-poster-verdict.js';
import {computeAnchors,anchorDigest} from '../src/catalog-enrichment-plan.js';
import {valueDigest} from '../src/film-metadata-provenance.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-poster-read-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);

const T='2026-12-21T00:00:00.000Z';
const URL1='https://image.tmdb.org/t/p/w342/abc.jpg';
const H=valueDigest(URL1);
let n=0;
function world(){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 return {file,db:d1Standin(file),exec:text=>{assert.equal(sqlite(file,text).status,0,text.slice(0,180));}};
}
const film=(id,tmdb)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T','${T}');`+(tmdb?`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${tmdb}',1,0);`:'');
const meta=(id,poster)=>`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('${id}',1,1999,100,'S',${poster===null?'NULL':"'"+poster+"'"},'https://e.test','[]','{}','${T}');`;
const field=(id,digest=H,tier='automatic')=>`INSERT INTO film_metadata_field (film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES ('${id}','poster','${tier}','tmdb','catalog_enrichment','tmdb','603','${'a'.repeat(64)}','confirmed','${T}','${T}','${digest}','k',1,'${T}');`;
const dim=(id,status='fresh',authority=null)=>`INSERT INTO film_dimension (film_id,dimension,status,authority,attempts,updated_at) VALUES ('${id}','metadata','${status}',${authority===null?'NULL':"'"+authority+"'"},0,'${T}');`;
const filmPart=(id,status='active')=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,due_since,updated_at) VALUES ('${id}','film','*',0,'${status}','live','${T}','${T}');`;
const core=(id,digest,absent)=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,due_since,film_json,updated_at) VALUES ('${id}','core','tmdb',0,'complete','live','${T}','${JSON.stringify({coverage:{anchorDigest:digest,absent}}).replace(/'/g,"''")}','${T}');`;

async function tmdbDigest(tmdb){
 return anchorDigest(computeAnchors([{scheme:'tmdb',value:String(tmdb),trusted:1,conflicting:0,otherOwner:false,retired:false}]));
}

// ---- live switch: bundled, Worker paints, the legacy writer and the footer stay off this path ----
assert.equal(bundledModules().includes('src/canonical-poster-read.js'),true);
assert.equal(bundledModules().includes('src/canonical-typed-absence.js'),true);
assert.equal(bundledModules().includes('src/canonical-poster-verdict.js'),true);
const worker=fs.readFileSync('src/worker.js','utf8');
assert.match(worker,/CanonicalPosterRead/);
assert.match(worker,/paintCanonicalFilmPagePoster/);
assert.match(worker,/FilmPersonAuthority\.database\(env\)/);
assert.doesNotMatch(worker,/env\.DB\b/);
assert.match(worker,/function catalogPosters\(metadata\)/);
assert.match(worker,/source:'metadata_cache'/);
const untouched=['src/discovery.js','src/catalog-poster-weekly.js','src/enrichment.js'];
for(const file of untouched){
 const text=fs.readFileSync(file,'utf8');
 assert.equal(/canonical-poster-read|canonical-typed-absence|canonical-poster-verdict/.test(text),false,file+' still does not import the canonical poster readers');
}
assert.equal(/canonical-poster-read|canonical-typed-absence|canonical-poster-verdict/.test(fs.readFileSync('src/canonical-catalog-reader.js','utf8')),false,'the catalog reader takes an injected posterReader, it does not import the modules');
for(const sql of Object.values(POSTER_READ_STATEMENTS))assert.match(sql,/^\s*SELECT\b/i);

// ---- typed absence: same rule as the drain, poster field ----
{
 const digest=await tmdbDigest('603');
 const anchors=[{scheme:'tmdb',value:'603',trusted:1,conflicting:0,otherOwner:false,retired:false}];
 const settled=[{source:'tmdb',status:'complete',digest,absent:['poster']}];
 assert.equal((await typedAbsentFields(settled,anchors)).has('poster'),true);
 assert.deepEqual(await typedPosterAbsence(settled,anchors),{typed:true});
 assert.deepEqual(await typedPosterAbsence([{source:'tmdb',status:'complete',digest,absent:[]}],anchors),{typed:false});
 assert.deepEqual(await typedPosterAbsence([{source:'tmdb',status:'due',digest,absent:['poster']}],anchors),{typed:false},'a non-terminal core row proves nothing');
 assert.deepEqual(await typedPosterAbsence([{source:'tmdb',status:'complete',digest:'0'.repeat(64),absent:['poster']}],anchors),{typed:false},'a stale digest proves nothing');
 assert.deepEqual(await typedPosterAbsence([{source:'tmdb',status:'complete',digest,absent:'not-json'}],anchors),{typed:false});
}

// ---- present, bound, redirected, missing, unknown, failed reads ----
{
 const w=world();
 const digest=await tmdbDigest('603');
 w.exec(film('film:tmdb:603','603')+meta('film:tmdb:603',URL1)+field('film:tmdb:603')+dim('film:tmdb:603')+filmPart('film:tmdb:603'));
 const got=(await readCanonicalPosters(w.db,['film:tmdb:603'],{nowMs:Date.parse(T)})).get('film:tmdb:603');
 assert.equal(got.verdict.state,'present');
 assert.equal(got.verdict.proof,'bound');
 assert.deepEqual(got.display,{poster:URL1,source:'canonical'});
 assert.equal(got.facts.absence.typed,false);
 assert.equal(got.verdict.negative,undefined,'present films have no work classification');
}
{
 const w=world();
 w.exec(film('film:tmdb:1','1')+film('film:tmdb:2','2')+meta('film:tmdb:1',URL1)+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:2','film:tmdb:1','${T}');`);
 const got=(await readCanonicalPosters(w.db,['film:tmdb:2'])).get('film:tmdb:2');
 assert.equal(got.identity.verdict,'redirected');
 assert.equal(got.identity.survivor,'film:tmdb:1');
 assert.equal(got.verdict.state,'present');
 assert.equal(got.display.poster,URL1);
}
// Batch identity is order-independent. Production merge deletes the retired film row; redirect is followed first either way.
{
 const w=world();
 w.exec(film('film:tmdb:1','1')+meta('film:tmdb:1',URL1)+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:2','film:tmdb:1','${T}');`);
 for(const ids of [['film:tmdb:1','film:tmdb:2'],['film:tmdb:2','film:tmdb:1']]){
  const got=await readCanonicalPosters(w.db,ids);
  const survivor=got.get('film:tmdb:1'),redirected=got.get('film:tmdb:2');
  assert.equal(survivor.identity.verdict,'found',ids.join(','));
  assert.equal(redirected.identity.verdict,'redirected',ids.join(','));
  assert.equal(redirected.identity.survivor,'film:tmdb:1',ids.join(','));
  assert.equal(redirected.identity.filmId,'film:tmdb:1',ids.join(','));
  assert.equal(survivor.verdict.state,'present',ids.join(','));
  assert.equal(redirected.verdict.state,'present',ids.join(','));
  assert.equal(survivor.display.poster,URL1,ids.join(','));
  assert.equal(redirected.display.poster,URL1,ids.join(','));
 }
}
// A later hop must still land on a survivor or intermediate that another requested Film already resolved.
{
 const w=world();
 w.exec(film('film:tmdb:1','1')+film('film:tmdb:2','2')+film('film:tmdb:3','3')+meta('film:tmdb:1',URL1)+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:2','film:tmdb:1','${T}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:3','film:tmdb:2','${T}');`);
 for(const ids of [['film:tmdb:1','film:tmdb:3'],['film:tmdb:3','film:tmdb:1'],['film:tmdb:2','film:tmdb:3'],['film:tmdb:3','film:tmdb:2']]){
  const got=await readCanonicalPosters(w.db,ids);
  for(const id of ids){
   const row=got.get(id);
   assert.equal(row.identity.filmId,'film:tmdb:1',ids.join(',')+' '+id);
   assert.equal(row.verdict.state,'present',ids.join(',')+' '+id);
   assert.equal(row.display.poster,URL1,ids.join(',')+' '+id);
   if(id==='film:tmdb:1')assert.equal(row.identity.verdict,'found',ids.join(',')+' '+id);
   else{
    assert.equal(row.identity.verdict,'redirected',ids.join(',')+' '+id);
    assert.equal(row.identity.survivor,'film:tmdb:1',ids.join(',')+' '+id);
   }
  }
 }
}
{
 const w=world();
 const digest=await tmdbDigest('7');
 w.exec(film('film:tmdb:7','7')+meta('film:tmdb:7',null)+dim('film:tmdb:7')+filmPart('film:tmdb:7')+core('film:tmdb:7',digest,['poster']));
 const got=(await readCanonicalPosters(w.db,['film:tmdb:7'],{nowMs:Date.parse(T)})).get('film:tmdb:7');
 assert.equal(got.facts.absence.typed,true);
 assert.equal(got.verdict.state,'missing');
 assert.equal(got.verdict.reason,'typed_absence');
 assert.deepEqual(got.display,{poster:null,source:null});
 assert.equal(got.verdict.negative.kind,'unreadable','canonical negatives are unavailable until an owner disposition; work is not actionable');
}
{
 const w=world();
 w.exec(film('film:tmdb:8','8')+meta('film:tmdb:8',null));
 const got=(await readCanonicalPosters(w.db,['film:tmdb:8'])).get('film:tmdb:8');
 assert.equal(got.verdict.state,'unknown');
 assert.equal(got.verdict.reason,'null_unproved');
 assert.deepEqual(got.display,{poster:null,source:null});
}
{
 const w=world();
 w.exec(film('film:tmdb:9','9')+meta('film:tmdb:9','/not-https.jpg'));
 const got=(await readCanonicalPosters(w.db,['film:tmdb:9'])).get('film:tmdb:9');
 assert.equal(got.verdict.state,'unknown');
 assert.equal(got.verdict.reason,'value_not_displayable');
 assert.deepEqual(posterPredicates('/not-https.jpg'),{readinessUsable:true,displayable:false},'readiness and display stay unreconciled');
 assert.deepEqual(posterPredicates(URL1),{readinessUsable:true,displayable:true});
}
{
 const w=world();
 const got=(await readCanonicalPosters(w.db,['film:tmdb:404'])).get('film:tmdb:404');
 assert.equal(got.identity.verdict,'absent');
 assert.equal(got.verdict.state,'not_applicable');
}
{
 const w=world();
 w.exec(film('film:tmdb:10','10')+film('film:tmdb:11','11')+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:10','film:tmdb:11','${T}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:11','film:tmdb:10','${T}');`);
 const got=(await readCanonicalPosters(w.db,['film:tmdb:10'])).get('film:tmdb:10');
 assert.equal(got.identity.verdict,'cycle');
 assert.equal(got.verdict.state,'not_applicable');
}

// Failed reads are unknown, never missing and never a fallback.
{
 const w=world();
 w.exec(film('film:tmdb:12','12')+meta('film:tmdb:12',URL1));
 const broken=d1Standin(w.file,{rewrite:sql=>sql.includes('film_metadata')&&!sql.includes('film_metadata_field')?'SELECT poster FROM missing_poster_table':sql});
 const got=(await readCanonicalPosters(broken,['film:tmdb:12'])).get('film:tmdb:12');
 assert.equal(got.verdict.state,'unknown');
 assert.equal(got.verdict.reason,'metadata_unavailable');
 assert.deepEqual(got.display,{poster:null,source:null});
}

// A supplied negative is used; the reader still never opens R2. Default remains unavailable.
{
 const w=world();
 w.exec(film('film:tmdb:13','13')+meta('film:tmdb:13',null)+dim('film:tmdb:13')+filmPart('film:tmdb:13'));
 const held={record:{status:'no_poster_on_tmdb',checkedAt:'2026-12-01T00:00:00.000Z',nextCheckAt:'2027-03-01T00:00:00.000Z'}};
 const got=(await readCanonicalPosters(w.db,['film:tmdb:13'],{nowMs:Date.parse(T),negatives:{'film:tmdb:13':held}})).get('film:tmdb:13');
 assert.equal(got.verdict.negative.kind,'no_poster_held');
}

// SELECT-only: every statement the stand-in sees is a SELECT, and a successful read writes nothing.
{
 const w=world();
 w.exec(film('film:tmdb:14','14')+meta('film:tmdb:14',URL1));
 const seen=[];
 const db=d1Standin(w.file,{onQuery:sql=>seen.push(sql)});
 const before=rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n;
 await readCanonicalPosters(db,['film:tmdb:14']);
 assert.ok(seen.length>0);
 for(const sql of seen)assert.match(sql,/^\s*SELECT\b/i,'read issued a non-SELECT: '+sql.slice(0,80));
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n,before);
}

await assert.rejects(()=>readCanonicalPosters(world().db,Array.from({length:POSTER_READ_MAX_FILMS+1},(_,i)=>'film:tmdb:'+i)),/poster_read_too_many/);

// ---- coverage: every canonical Film in exactly one class; unreadable is null, never zero ----
const part=(id,reason,status='active')=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,due_since,updated_at) VALUES ('${id}','film','*',0,'${status}',${reason?`'${reason}'`:'NULL'},'live','${T}','${T}');`;
const coreRow=(id,status,source='tmdb')=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,cohort,due_since,updated_at) VALUES ('${id}','core','${source}',0,'${status}','live','${T}','${T}');`;
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
async function catalogue(){
 const w=world(),F=n=>'film:tmdb:'+n;
 w.exec([
  film(F(1),'1')+meta(F(1),URL1),                                                                             // shown
  film(F(2),'2')+part(F(2),'check_anchors'),                                                                 // no metadata row, anchors owed
  film(F(3),'3')+meta(F(3),null)+part(F(3),null)+coreRow(F(3),'due'),                                        // core owed
  film(F(4),'4')+part(F(4),null)+coreRow(F(4),'deferred_repair'),                                            // core owed after failures
  film(F(5),'5'),                                                                                            // not registered for enrichment yet
  film(F(6),'6')+meta(F(6),null)+part(F(6),null)+core(F(6),await tmdbDigest('6'),['poster']),                // the source has none
  film(F(7),'7')+meta(F(7),null)+part(F(7),null)+core(F(7),await tmdbDigest('7'),[]),                        // finished, absence not proved
  film(F(8),'8')+meta(F(8),'http://image.test/a.jpg')+part(F(8),null)+coreRow(F(8),'complete'),              // stored, not displayable
  film(F(9),'9')+part(F(9),null,'identity_disagreement'),                                                    // identity disagreement
  film(F(10),'10')+part(F(10),null)+coreRow(F(10),'needs_attention'),                                        // waits for a person
  film(F(11),'11')+meta(F(11),null)+part(F(11),null)+coreRow(F(11),'complete')+coreRow(F(11),'due','wikidata'), // Wikidata never brings a poster
  film(F(12),'12')+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${F(12)}','${F(1)}','${T}');`, // a redirect source is not a Film of the catalogue
 ].join(''));
 return w;
}
{
 const w=await catalogue(),before=fs.readFileSync(w.file),seen=[];
 const {coverage,gaps}=await readPosterCoverage(d1Standin(w.file,{onQuery:sql=>seen.push(sql)}));
 assert.deepEqual([coverage.complete,coverage.problems,coverage.films,coverage.withPoster,coverage.withoutPoster],[true,[],11,1,10]);
 assert.deepEqual([coverage.awaitingCore,coverage.noPosterAtSource,coverage.unproved],[4,1,5]);
 assert.deepEqual(coverage.reasons,{awaitingCore:{anchors_due:1,core_due:2,not_registered:1},noPosterAtSource:{typed_absence:1},unproved:{null_unproved:2,value_not_displayable:1,identity_disagreement:1,core_needs_attention:1}});
 assert.equal(coverage.withPoster+coverage.awaitingCore+coverage.noPosterAtSource+coverage.unproved,coverage.films,'the classes are a partition');
 assert.deepEqual(coverage.sample.noPosterAtSource,[{filmId:'film:tmdb:6',reason:'typed_absence'}]);
 assert.deepEqual(gaps.get('film:tmdb:8'),{kind:'unproved',reason:'value_not_displayable'});
 assert.equal(gaps.has('film:tmdb:1')||gaps.has('film:tmdb:12'),false);
 for(const sql of seen)assert.match(sql,/^\s*SELECT\b/i);
 assert.deepEqual(fs.readFileSync(w.file),before,'the coverage read writes nothing');
}
{
 const w=world();
 const {coverage}=await readPosterCoverage(w.db);
 assert.deepEqual([coverage.complete,coverage.films,coverage.withPoster,coverage.awaitingCore],[true,0,0,0],'an empty catalogue that was read is a real zero');
}
// Every statement that fails makes every number unknown.
{
 const w=await catalogue(),unknown=unknownPosterCoverage('facts_unreadable');
 assert.deepEqual([unknown.films,unknown.withPoster,unknown.withoutPoster,unknown.awaitingCore,unknown.noPosterAtSource,unknown.unproved],Array(6).fill(null));
 for(const [name,sql] of Object.entries(POSTER_READ_STATEMENTS)){
  if(name==='LETTERBOXD_SQL')continue;
  const broken=d1Standin(w.file,{rewrite:text=>text===sql?'SELECT x FROM missing_table':text});
  assert.deepEqual(await readPosterCoverage(broken),{coverage:unknown,gaps:null},name);
 }
}
// The marker: closed, absent and moved during the read are refusals with their own code.
{
 const w=await catalogue(),env=db=>({DB:db});
 const code=async e=>{const {coverage,gaps}=await canonicalPosterCoverage(e);assert.equal(coverage.complete,false);assert.equal(coverage.films,null);assert.equal(gaps,null);return coverage.problems;};
 assert.deepEqual(await code({}),['storage_unavailable'],'no binding');
 assert.deepEqual(await code(env(w.db)),['storage_unavailable'],'a marker that is not served refuses in the authority reader');
 w.exec(OPEN);
 assert.equal((await canonicalPosterCoverage(env(w.db))).coverage.films,11);
 let moved=false;
 const moving=d1Standin(w.file,{onQuery:sql=>{if(!moved&&sql.includes('tmdb_retirement_decision')){moved=true;w.exec("UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");}}});
 assert.deepEqual(await code(env(moving)),['film_person_moved']);
 assert.deepEqual(await code(env(w.db)),['film_person_not_open'],'held');
}
// Letterboxd ids of a programme: displayable or null, an unowned id is not observed, a failed read is not an empty map.
{
 const w=world(),lid=(id,value,trusted=1)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','letterboxd','${value}',${trusted},0);`;
 w.exec(film('film:a')+lid('film:a','aa')+meta('film:a',URL1)+film('film:b')+lid('film:b','bb')+film('film:c')+lid('film:c','cc')+meta('film:c','http://x.test/a.jpg')+film('film:d')+lid('film:d','dd',0));
 assert.deepEqual([...await readLetterboxdPosters({DB:w.db},['aa','bb','cc','dd','ee'])].sort(),[['aa',{filmId:'film:a',poster:URL1}],['bb',{filmId:'film:b',poster:null}],['cc',{filmId:'film:c',poster:null}]]);
 assert.equal(await readLetterboxdPosters({DB:d1Standin(w.file,{rewrite:()=>'SELECT x FROM missing_table'})},['aa']),null);
}

// Display adapter: present only; no cache fallback input exists.
assert.deepEqual(displayPoster(canonicalPosterVerdict({identity:{verdict:'found'},metadata:{row:{poster:URL1}},field:{row:null},dimension:{row:null},state:{filmPart:null},absence:{typed:false},negative:{record:null},nowMs:Date.parse(T)})),{poster:URL1,source:'canonical'});
assert.deepEqual(displayPoster({state:'unknown',value:null}),{poster:null,source:null});
assert.deepEqual(displayPoster({state:'missing',value:null}),{poster:null,source:null});

console.log('canonical-poster-read: ok');
