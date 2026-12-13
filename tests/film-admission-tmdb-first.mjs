// ADR 0256 slice S7 (DORMANT): a verified eligible TMDB movie admits through the existing unified commit, and the Letterboxd id stays unknown until a Letterboxd-first proof attaches it.
// Real migrations, receipts and the fenced batch. Offline: no Worker, network, R2 or production. The live Discovery writer is not called.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {TMDB_MOVIE_PROOF_KIND,admitUnified,tmdbMovieProofDigest,verifiedTmdbMovie} from '../src/film-admission-unified.js';
import {admitDiscoveryMovie,discoveryMovieProof,reconcileDiscoveryMovie,sweepDiscoveryMovies} from '../src/discovery-unified-admission.js';
import {discoveryLocalizationUnit} from '../src/canonical-discovery-admission-producer.js';
import {readSchemePresence} from '../src/identity-evidence-state.js';

const policyContext=vm.createContext({console});
vm.runInContext(fs.readFileSync('src/domain/resolution-acceptance.js','utf8'),policyContext);
globalThis.policyExcludedPresentedFilm=policyContext.policyExcludedPresentedFilm;
assert.equal(typeof globalThis.policyExcludedPresentedFilm,'function');

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-tmdb-first-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
let copies=0;
const fresh=(mode='d1',options)=>{
 const file=path.join(root,'t-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file,{exprDepth:100,...options});
 return {file,db,env:{DB:db}};
};
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const sha=c=>c.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const films=file=>rows(file,'SELECT id,canonical_identity,original_title FROM film ORDER BY id');
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting,provenance_json FROM film_external_id ORDER BY film_id,scheme,value');
const receipts=file=>rows(file,"SELECT state,operation_key,operation,origin FROM canonical_write_receipt ORDER BY operation_key,state");
const revision=(file,id)=>Number(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(id))[0]?.revision??0);
const facts=file=>JSON.stringify({films:films(file),claims:claims(file),alias:rows(file,'SELECT film_id,kind,value FROM film_alias'),rated:rows(file,'SELECT film_id FROM film_rated_admission'),evidence:rows(file,'SELECT evidence_key FROM film_identity_evidence')});
const evidenceOf=async({lid='Ab1',tmdb='603',digest=sha('e')}={})=>planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:digest,sourceRef:'check:'+lid,observedAt:'2026-11-25T11:59:00.000Z'});

function storeAdmission(file,{tmdb='603',title='The Matrix',generation=1,state='current',kind='movie',identity=null,observation=null,extra={}}={}){
 const canonical=identity??((kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb);
 const payload=JSON.stringify({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:canonical,title,...extra});
 sqlite(file,'INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('+[q('tmdb_'+tmdb),q(String(tmdb)),q(kind),q(canonical),observation==null?'NULL':q(observation),q('run-1'),String(generation),q(state),q(payload)].join(',')+')');
 return {film_id:'tmdb_'+tmdb,tmdb_id:String(tmdb),media_kind:kind,canonical_identity:canonical,observation_key:observation,generation,state,payload_json:payload};
}
const abandon=file=>sqlite(file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE state IN ('pending','failed','unknown')");

{
 const base={tmdb:'603',kind:TMDB_MOVIE_PROOF_KIND,source:'discovery',canonicalIdentity:'tmdb:603',generation:1,observationKey:null,title:'The Matrix'};
 const digest=await tmdbMovieProofDigest(base);
 assert.equal((await verifiedTmdbMovie({...base,proofDigest:digest})).ok,true);
 for(const [over,reason] of [[{kind:'page_check'},'proof_kind_not_allowed'],[{lid:'Ab1'},'lid_not_allowed'],[{proofDigest:sha('z')},'proof_digest_mismatch'],[{canonicalIdentity:'tmdb_tv:603'},'canonical_identity'],[{source:'letterboxd'},'source_not_discovery'],[{generation:-1},'generation'],[{title:'  '},'title']]){
  const facts={...base,...over};
  if(!('proofDigest' in over)){
   try{facts.proofDigest=await tmdbMovieProofDigest({tmdb:facts.tmdb,generation:facts.generation,observationKey:facts.observationKey??null,title:facts.title});}
   catch{facts.proofDigest=sha('e');}
  }
  assert.deepEqual([ (await verifiedTmdbMovie(facts)).ok, (await verifiedTmdbMovie(facts)).reason ],[false,reason],JSON.stringify(over));
 }
}

{
 const f=fresh('closed');
 const row=storeAdmission(f.file);
 const before=facts(f.file);
 await assert.rejects(admitDiscoveryMovie(f.env,row),code('letterboxd_admission_closed'));
 assert.equal(facts(f.file),before);
 assert.equal(receipts(f.file).length,0);
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 const before=facts(f.file);
 const bad=await discoveryMovieProof(row);
 bad.proof.proofDigest=sha('z');
 const refused=await admitUnified(f.env,{tmdb:'603',proof:bad.proof});
 assert.equal(refused.outcome,'refused');
 assert.equal(refused.reason,'proof_digest_mismatch');
 assert.equal(facts(f.file),before);
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 const admitted=await admitDiscoveryMovie(f.env,row);
 assert.equal(admitted.outcome,'admitted');
 assert.equal(admitted.id,'film:tmdb:603');
 const film=films(f.file);
 assert.deepEqual(film,[{id:'film:tmdb:603',canonical_identity:'tmdb:603',original_title:'The Matrix'}]);
 const held=claims(f.file);
 assert.equal(held.length,1);
 assert.equal(held[0].scheme,'tmdb');
 assert.equal(held[0].value,'603');
 assert.equal(held[0].trusted,1);
 const provenance=JSON.parse(held[0].provenance_json);
 assert.equal(provenance.source,'discovery');
 assert.equal(provenance.proofDigest,(await discoveryMovieProof(row)).proof.proofDigest);
 assert.equal(rows(f.file,"SELECT film_id FROM film_external_id WHERE scheme='letterboxd'").length,0);
 assert.equal(rows(f.file,'SELECT film_id FROM film_alias').length,0);
 assert.equal(rows(f.file,'SELECT film_id FROM film_rated_admission').length,0);
 assert.equal(rows(f.file,'SELECT evidence_key FROM film_identity_evidence').length,0);
 const applied=receipts(f.file).filter(item=>item.operation_key==='admission:tmdb:603'&&item.state==='applied');
 assert.equal(applied.length,1);
 assert.equal(revision(f.file,'film:tmdb:603'),1);
 const indexed=rows(f.file,"SELECT term FROM film_search_term WHERE film_id='film:tmdb:603' AND kind='name'");
 assert.ok(indexed.some(item=>/matrix/i.test(item.term)),JSON.stringify(indexed));
 const again=await admitDiscoveryMovie(f.env,row);
 assert.equal(again.outcome,'present');
 assert.equal(again.id,'film:tmdb:603');
 const stable=facts(f.file);
 sqlite(f.file,"UPDATE discovery_admission SET generation=2 WHERE tmdb_id='603'");
 const moved={...row,generation:2};
 const present=await admitDiscoveryMovie(f.env,moved);
 assert.equal(present.outcome,'present');
 assert.equal(JSON.parse(claims(f.file)[0].provenance_json).proofDigest,provenance.proofDigest);
 assert.equal(facts(f.file),stable);
 const presence=await readSchemePresence(f.env,{filmId:'film:tmdb:603',scheme:'letterboxd'});
 assert.deepEqual(presence,{kind:'scheme_presence',scheme:'letterboxd',filmId:'film:tmdb:603',state:'missing',persisted:false});
 const movie=await readSchemePresence(f.env,{filmId:'film:tmdb:603',scheme:'tmdb'});
 assert.equal(movie.state,'verified');
 assert.equal(movie.value,'603');
 assert.equal(movie.persisted,true);
 assert.equal((await readSchemePresence(f.env,{filmId:'film:tmdb:603',scheme:'imdb'})).state,'invalid');
}

{
 const f=fresh();
 const proof={source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Матрица',originalTitle:'The Matrix',observedAt:'2026-11-25T11:59:00.000Z'};
 const row=storeAdmission(f.file,{title:'Матрица',extra:{titleSource:proof}});
 const admitted=await admitDiscoveryMovie(f.env,row);
 assert.equal(admitted.outcome,'admitted');
 assert.equal(films(f.file)[0].original_title,'The Matrix');
 const unit=await discoveryLocalizationUnit(f.env,row,STAMP);
 assert.equal(unit.absent,undefined);
 assert.equal(unit.id,'film:tmdb:603');
 assert.equal(unit.input.sources[0].value,'Матрица');
}

{
 const f=fresh();
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:603',1,'tmdb:603',NULL,'"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:603','tmdb','603',1,0,'{}');");
 const row=storeAdmission(f.file,{title:'The Matrix'});
 const filled=await admitDiscoveryMovie(f.env,row);
 assert.equal(filled.outcome,'attached');
 assert.equal(films(f.file)[0].original_title,'The Matrix');
 const filledIndex=rows(f.file,"SELECT term FROM film_search_term WHERE film_id='film:tmdb:603' AND kind='name'");
 assert.ok(filledIndex.some(item=>/matrix/i.test(item.term)),JSON.stringify(filledIndex));
 assert.equal(claims(f.file).length,1);
 assert.equal(claims(f.file)[0].provenance_json,'{}');
 sqlite(f.file,"UPDATE film SET original_title='Kept' WHERE id='film:tmdb:603'");
 const kept=await admitDiscoveryMovie(f.env,{...row,payload_json:JSON.stringify({id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'Other'})});
 assert.equal(kept.outcome,'present');
 assert.equal(films(f.file)[0].original_title,'Kept');
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 sqlite(f.file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:z','retire','Ab1','603','77','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"')");
 const retired=await admitDiscoveryMovie(f.env,row);
 assert.equal(retired.outcome,'conflict');
 assert.equal(retired.reason,'tmdb_retired');
 assert.equal(films(f.file).length,0);
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:other',1,NULL,'Seed','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','tmdb','603',0,1,'{}');");
 const blocked=await admitDiscoveryMovie(f.env,row);
 assert.equal(blocked.outcome,'conflict');
 assert.equal(blocked.reason,'claim_held_untrusted_or_conflicting');
 assert.equal(films(f.file).map(item=>item.id).join(),'film:other');
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:603',1,'tmdb:999','Seed','"+STAMP+"')");
 const occupied=await admitDiscoveryMovie(f.env,row);
 assert.equal(occupied.outcome,'conflict');
 assert.equal(occupied.reason,'mint_id_occupied');
 assert.equal(films(f.file)[0].canonical_identity,'tmdb:999');
 assert.equal(claims(f.file).length,0);
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:other',1,'tmdb:999','Seed','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','tmdb','603',1,0,'{}');");
 const mismatched=await admitDiscoveryMovie(f.env,row);
 assert.equal(mismatched.outcome,'conflict');
 assert.equal(mismatched.reason,'canonical_identity_mismatch');
 assert.equal(films(f.file).map(item=>item.id).join(),'film:other');
 assert.equal(films(f.file)[0].canonical_identity,'tmdb:999');
}

{
 const f=fresh();
 const tv=storeAdmission(f.file,{kind:'tv',identity:'tmdb_tv:603'});
 assert.equal((await discoveryMovieProof(tv)).reason,'not_a_current_movie');
 const entry=storeAdmission(f.file,{tmdb:'604',extra:{kind:'tv'}});
 assert.equal((await discoveryMovieProof(entry)).reason,'not_eligible');
 const documentary=storeAdmission(f.file,{tmdb:'605',extra:{genreIds:[99]}});
 assert.equal((await discoveryMovieProof(documentary)).reason,'policy_excluded');
 assert.equal(films(f.file).length,0);
}

{
 let moved=false;
 const f=fresh('d1',{onBatch:async statements=>{
  if(!moved&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){moved=true;sqlite(f.file,"UPDATE discovery_admission SET generation=9 WHERE tmdb_id='603'");}
 }});
 const row=storeAdmission(f.file);
 const failed=await admitDiscoveryMovie(f.env,row);
 assert.notEqual(failed.outcome,'admitted');
 assert.equal(films(f.file).length,0);
 abandon(f.file);
 const recovered=await reconcileDiscoveryMovie(f.env,'603');
 assert.equal(recovered.outcome,'admitted');
 assert.equal(films(f.file)[0].id,'film:tmdb:603');
}

{
 let lost=false;
 const f=fresh('d1',{onBatch(statements){if(!lost&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){lost=true;throw new Error('lost commit');}}});
 const row=storeAdmission(f.file);
 let crashed;
 try{crashed=await admitDiscoveryMovie(f.env,row);}catch(error){crashed={outcome:'thrown',message:error.message};}
 assert.notEqual(crashed.outcome,'admitted');
 assert.equal(films(f.file).length,0);
 abandon(f.file);
 const recovered=await admitDiscoveryMovie(f.env,row);
 assert.equal(recovered.outcome,'admitted');
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 const [a,b]=await Promise.all([admitDiscoveryMovie(f.env,row),admitDiscoveryMovie(f.env,row)]);
 assert.equal(films(f.file).length,1);
 assert.ok([a.outcome,b.outcome].includes('admitted'));
 const third=await admitDiscoveryMovie(f.env,row);
 assert.equal(third.outcome,'present');
 assert.equal(films(f.file).length,1);
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 const minted=await admitDiscoveryMovie(f.env,row);
 assert.equal(minted.outcome,'admitted');
 const digest=sha('e');
 const evidence=await evidenceOf({digest});
 const attached=await admitUnified(f.env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence});
 assert.equal(attached.outcome,'attached');
 assert.equal(attached.id,'film:tmdb:603');
 const held=claims(f.file);
 assert.deepEqual(held.map(item=>item.scheme).sort(),['letterboxd','tmdb']);
 assert.equal(rows(f.file,'SELECT evidence_key FROM film_identity_evidence').length,1);
 assert.equal(films(f.file).length,1);
 assert.ok(revision(f.file,'film:tmdb:603')>1);
}

{
 const f=fresh();
 storeAdmission(f.file);
 const digest=sha('b');
 const evidence=await evidenceOf({digest});
 const first=await admitUnified(f.env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence});
 assert.equal(first.outcome,'admitted',JSON.stringify(first));
 const before=facts(f.file);
 const later=await reconcileDiscoveryMovie(f.env,'603');
 assert.equal(later.outcome,'present');
 assert.equal(facts(f.file),before);
}

{
 const f=fresh();
 storeAdmission(f.file,{tmdb:'603'});
 storeAdmission(f.file,{tmdb:'604',title:'Second'});
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:604',1,'tmdb:604','Second','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:604','tmdb','604',1,0,'{}');");
 const swept=await sweepDiscoveryMovies(f.env,{limit:5});
 assert.deepEqual(swept.results.map(item=>item.tmdbId),['603']);
 assert.equal(swept.results[0].outcome,'admitted');
 assert.equal(films(f.file).map(item=>item.id).sort().join(),'film:tmdb:603,film:tmdb:604');
 const none=await reconcileDiscoveryMovie(f.env,'999');
 assert.equal(none.outcome,'refused');
 assert.equal(none.reason,'source_unavailable');
}

{
 const producer=fs.readFileSync('src/canonical-discovery-admission-producer.js','utf8');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const build=fs.readFileSync('build.mjs','utf8');
 const adapter=fs.readFileSync('src/discovery-unified-admission.js','utf8');
 assert.equal(producer.includes("from './discovery-unified-admission.js'"),false);
 assert.equal(worker.includes('discovery-unified-admission'),false);
 assert.equal(build.includes('discovery-unified-admission'),false);
 assert.equal(/\bfetch\s*\(/.test(adapter),false);
 assert.equal(adapter.includes('mutateFilm('),false);
 assert.equal(adapter.includes("canonical-mutations.js"),false);
}

console.log('film-admission-tmdb-first: ok');
