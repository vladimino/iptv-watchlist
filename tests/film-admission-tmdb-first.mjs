import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// ADR 0256 slice S7: a verified eligible TMDB movie admits through the existing unified commit, and the Letterboxd id stays unknown until a Letterboxd-first proof attaches it.
// Real migrations, receipts and the fenced batch. Offline: no Worker, network, R2 or production. The live Discovery call site is covered here together with the historical mutateFilm unit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {TMDB_MOVIE_PROOF_KIND,admitUnified,proofFromDiscoveryRow,tmdbMovieProofDigest,verifiedTmdbMovie} from '../src/film-admission-unified.js';
import {admitDiscoveryMovie,discoveryMovieProof,reconcileDiscoveryMovie,sweepDiscoveryMovies} from '../src/discovery-unified-admission.js';
import {admissionInput,admitDiscoveryFilms,applyDiscoveryAdmission,applyDiscoveryLocalization,discoveryLocalizationUnit} from '../src/canonical-discovery-admission-producer.js';
import {readSchemePresence} from '../src/identity-evidence-state.js';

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
{
 const payload={id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'The Matrix'};
 const row={state:'current',media_kind:'movie',tmdb_id:'603',canonical_identity:'tmdb:603',observation_key:null,generation:1,payload_json:JSON.stringify(payload)};
 assert.equal(proofFromDiscoveryRow(row).facts.title,admissionInput('tmdb_603',payload,STAMP).title);
 const proved={...payload,title:'Матрица',titleSource:{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Матрица',originalTitle:'The Matrix',observedAt:'2026-11-25T11:59:00.000Z'}};
 assert.equal(proofFromDiscoveryRow({...row,payload_json:JSON.stringify(proved)}).facts.title,admissionInput('tmdb_603',proved,STAMP).title);
 assert.equal(proofFromDiscoveryRow({...row,payload_json:JSON.stringify(proved)}).facts.title,'The Matrix');
}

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
 const stale=await admitDiscoveryMovie(f.env,row);
 assert.equal(stale.outcome,'refused');
 assert.equal(stale.reason,'proof_not_authoritative');
 assert.equal(facts(f.file),stable);
 const present=await reconcileDiscoveryMovie(f.env,'603');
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
 const written=await applyDiscoveryLocalization(f.env,{tmdbId:'603',now:()=>STAMP});
 assert.equal(written.state,'applied',JSON.stringify(written));
 assert.equal(rows(f.file,"SELECT value FROM film_localization_source WHERE film_id='film:tmdb:603'")[0].value,'Матрица');
 const localized=rows(f.file,"SELECT state,operation FROM canonical_write_receipt WHERE operation='film_localization_projection'");
 assert.equal(localized.filter(item=>item.state==='applied').length,1);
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
 const lied=await admitDiscoveryMovie(f.env,{...row,payload_json:JSON.stringify({id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'Other'})});
 assert.equal(lied.outcome,'refused');
 assert.equal(lied.reason,'proof_not_authoritative');
 assert.equal(films(f.file)[0].original_title,'Kept');
 const kept=await admitDiscoveryMovie(f.env,row);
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
 const changed=JSON.stringify({id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'Changed'});
 const f=fresh('d1',{onBatch:async statements=>{
  if(!moved&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){moved=true;sqlite(f.file,'UPDATE discovery_admission SET payload_json='+q(changed)+" WHERE tmdb_id='603'");}
 }});
 const row=storeAdmission(f.file);
 const failed=await admitDiscoveryMovie(f.env,row);
 assert.notEqual(failed.outcome,'admitted',JSON.stringify(failed));
 assert.equal(films(f.file).length,0);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='abandoned' AND error_class='superseded_by_retry'")[0].n,0,'the test does not abandon a receipt itself');
 const recovered=await reconcileDiscoveryMovie(f.env,'603');
 assert.equal(recovered.outcome,'admitted',JSON.stringify(recovered));
 assert.equal(films(f.file)[0].original_title,'Changed');
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='abandoned' AND error_class='superseded_by_retry'")[0].n>=1,true,'the failed reservation was superseded by the key protocol');
}

{
 let armed=true;
 const f=fresh('d1',{onBatch:async statements=>{if(armed&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){armed=false;throw new Error('worker died before the commit');}}});
 const row=storeAdmission(f.file);
 await assert.rejects(()=>admitDiscoveryMovie(f.env,row),code('film_person_unavailable'));
 assert.equal(films(f.file).length,0);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0);
 const healed=await admitDiscoveryMovie(f.env,row);
 assert.equal(healed.outcome,'admitted',JSON.stringify(healed));
 assert.equal(films(f.file)[0].id,'film:tmdb:603');
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='abandoned' AND error_class='superseded_by_retry'")[0].n>=1,true,'the unresolved attempt of the crash was superseded by the protocol');
}

{
 const f=fresh();
 const row=storeAdmission(f.file);
 const real=f.db.batch.bind(f.db);
 let lost=true;
 f.db.batch=async statements=>{const out=await real(statements);if(lost&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){lost=false;throw new Error('connection lost after commit');}return out;};
 await assert.rejects(()=>admitDiscoveryMovie(f.env,row),code('film_person_unavailable'));
 assert.equal(films(f.file).length,1,'the batch did commit');
 const before=facts(f.file);
 const retry=await admitDiscoveryMovie(f.env,row);
 assert.equal(retry.outcome,'present',JSON.stringify(retry));
 assert.equal(facts(f.file),before);
 assert.equal(receipts(f.file).filter(item=>item.operation_key==='admission:tmdb:603'&&item.state==='applied').length,1);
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
 assert.equal(none.outcome,'source_unavailable');
 assert.equal(none.terminal,false);
 assert.equal(none.reason,'source_unavailable');
}

{
 const f=fresh();
 const forged=async tmdb=>{const facts={tmdb,kind:TMDB_MOVIE_PROOF_KIND,source:'discovery',canonicalIdentity:'tmdb:'+tmdb,generation:1,observationKey:null,title:'The Matrix'};return {...facts,proofDigest:await tmdbMovieProofDigest(facts)};};
 const missing=await admitUnified(f.env,{tmdb:'603',proof:await forged('603')});
 assert.equal(missing.outcome,'refused');
 assert.equal(missing.reason,'source_unavailable');
 storeAdmission(f.file,{tmdb:'603',title:'The Matrix'});
 const lied=await forged('603');
 lied.title='Forged';
 lied.proofDigest=await tmdbMovieProofDigest({tmdb:'603',generation:1,observationKey:null,title:'Forged'});
 const renamed=await admitUnified(f.env,{tmdb:'603',proof:lied});
 assert.equal(renamed.outcome,'refused');
 assert.equal(renamed.reason,'proof_not_authoritative');
 storeAdmission(f.file,{tmdb:'605',title:'Doc',extra:{genreIds:[99]}});
 const excluded=await admitUnified(f.env,{tmdb:'605',proof:await forged('605')});
 assert.equal(excluded.outcome,'refused');
 assert.equal(excluded.reason,'policy_excluded');
 storeAdmission(f.file,{tmdb:'604',title:'Show',extra:{kind:'tv'}});
 const television=await admitUnified(f.env,{tmdb:'604',proof:await forged('604')});
 assert.equal(television.outcome,'refused');
 assert.equal(television.reason,'not_eligible');
 storeAdmission(f.file,{tmdb:'606',title:'Real'});
 sqlite(f.file,"UPDATE discovery_admission SET payload_json="+q(JSON.stringify({id:'tmdb_606',tmdbId:'606',canonicalIdentity:'tmdb:999',title:'Real'}))+" WHERE tmdb_id='606'");
 const mismatched=await admitUnified(f.env,{tmdb:'606',proof:await forged('606')});
 assert.equal(mismatched.outcome,'refused');
 assert.equal(mismatched.reason,'not_eligible');
 assert.equal(films(f.file).length,0);
 const replay=await admitDiscoveryMovie(f.env,storeAdmission(f.file,{tmdb:'700',title:'Replay'}));
 assert.equal(replay.outcome,'admitted');
 const again=await admitDiscoveryMovie(f.env,{film_id:'tmdb_700',tmdb_id:'700',media_kind:'movie',canonical_identity:'tmdb:700',observation_key:null,generation:1,state:'current',payload_json:rows(f.file,"SELECT payload_json FROM discovery_admission WHERE tmdb_id='700'")[0].payload_json});
 assert.equal(again.outcome,'present');
 assert.equal(films(f.file).map(item=>item.id).join(),'film:tmdb:700');
}

{
 const f=fresh();
 for(const id of ['1','2','3','4','5'])storeAdmission(f.file,{tmdb:id,title:'Doc '+id,extra:{genreIds:[99]}});
 storeAdmission(f.file,{tmdb:'900',title:'Eligible'});
 let admitted=null;
 for(let call=0;call<12&&!admitted;call++){
  const swept=await sweepDiscoveryMovies(f.env,{limit:5});
  assert.ok(swept.results.length<=5);
  admitted=swept.results.find(item=>item.tmdbId==='900'&&item.outcome==='admitted')||null;
 }
 assert.ok(admitted,'a refused prefix larger than the page must not hide the later movie');
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:900']);
}

{
 const f=fresh();
 storeAdmission(f.file,{tmdb:'611',title:'One'});
 storeAdmission(f.file,{tmdb:'612',title:'Two'});
 const stopped=await sweepDiscoveryMovies(f.env,{limit:5,deadline:Date.now()-1000});
 assert.deepEqual(stopped.results,[]);
 assert.equal(films(f.file).length,0);
 const first=await sweepDiscoveryMovies(f.env,{limit:1});
 assert.equal(first.results.length,1);
 assert.equal(first.results[0].outcome,'admitted');
 const second=await sweepDiscoveryMovies(f.env,{limit:1});
 assert.equal(second.results.length,1);
 assert.equal(second.results[0].outcome,'admitted');
 assert.notEqual(first.results[0].tmdbId,second.results[0].tmdbId);
 assert.deepEqual(films(f.file).map(item=>item.id).sort(),['film:tmdb:611','film:tmdb:612']);
}

{
 let once=false,racer=null;
 const f=fresh('d1',{onBatch:async statements=>{
  if(once||!statements.some(item=>/INSERT INTO film \(/.test(item.text)))return;
  once=true;
  const other={DB:d1Standin(f.file,{exprDepth:100})};
  const digest=sha('e');
  racer=await admitUnified(other,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence:await evidenceOf({digest})});
 }});
 const row=storeAdmission(f.file);
 const minted=await admitDiscoveryMovie(f.env,row);
 assert.equal(once,true);
 assert.equal(racer.outcome,'wait',JSON.stringify(racer));
 assert.equal(racer.key,'admission:tmdb:603');
 assert.equal(minted.outcome,'admitted');
 const digest=sha('e');
 const attached=await admitUnified(f.env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence:await evidenceOf({digest})});
 assert.equal(attached.outcome,'attached',JSON.stringify(attached));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.deepEqual(claims(f.file).map(item=>item.scheme).sort(),['letterboxd','tmdb']);
 assert.equal(rows(f.file,'SELECT evidence_key FROM film_identity_evidence').length,1);
 const applied=receipts(f.file).filter(item=>item.state==='applied').map(item=>item.operation_key).sort();
 assert.ok(applied.includes('admission:lid:Ab1')&&applied.includes('admission:tmdb:603'));
 assert.equal((await admitDiscoveryMovie(f.env,row)).outcome,'present');
}

{
 let once=false,racer=null;
 const rowHolder={};
 const f=fresh('d1',{onBatch:async statements=>{
  if(once||!statements.some(item=>/INSERT INTO film \(/.test(item.text)))return;
  once=true;
  const other={DB:d1Standin(f.file,{exprDepth:100})};
  racer=await admitDiscoveryMovie(other,rowHolder.row);
 }});
 rowHolder.row=storeAdmission(f.file);
 const digest=sha('c');
 const first=await admitUnified(f.env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence:await evidenceOf({digest})});
 assert.equal(once,true);
 assert.equal(racer.outcome,'wait',JSON.stringify(racer));
 assert.equal(racer.key,'admission:tmdb:603');
 assert.equal(first.outcome,'admitted',JSON.stringify(first));
 const later=await admitDiscoveryMovie(f.env,rowHolder.row);
 assert.equal(later.outcome,'present',JSON.stringify(later));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.deepEqual(claims(f.file).map(item=>item.scheme).sort(),['letterboxd','tmdb']);
 assert.equal(rows(f.file,'SELECT evidence_key FROM film_identity_evidence').length,1);
 assert.equal(films(f.file).length,1);
}

{
 const f=fresh();
 storeAdmission(f.file,{title:'Admitted Title'});
 const old=await applyDiscoveryAdmission(f.env,{event:'discovery:admission',input:{tmdbId:'603',title:'Admitted Title',at:STAMP},now:()=>STAMP});
 assert.equal(old.state,'applied');
 const next=await admitDiscoveryFilms(f.env,{films:{tmdb_603:{id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'Admitted Title'}},written:['tmdb_603'],sweepLimit:0,localizationLimit:0});
 assert.equal(next.noop,1,JSON.stringify(next));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.equal(JSON.parse(claims(f.file).find(item=>item.scheme==='tmdb').provenance_json).proofDigest,undefined,'a straggler claim is not rewritten');
}
{
 // The historical unit commits the input it captured after the row is no longer a current eligible movie. It takes no admission:tmdb reservation. present and the sweep leave the claim, and a later pair attaches to that holder.
 const f=fresh();
 storeAdmission(f.file,{state:'superseded',title:'The Matrix'});
 const old=await applyDiscoveryAdmission(f.env,{event:'discovery:admission',input:{tmdbId:'603',title:'The Matrix',at:STAMP},now:()=>STAMP});
 assert.equal(old.state,'applied');
 assert.equal(receipts(f.file).some(item=>item.operation_key==='admission:tmdb:603'),false);
 const swept=await admitDiscoveryFilms(f.env,{films:{},written:[],sweepLimit:5,localizationLimit:0});
 assert.equal(swept.applied,0,JSON.stringify(swept));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.equal(JSON.parse(claims(f.file).find(item=>item.scheme==='tmdb').provenance_json).proofDigest,undefined);
 const digest=sha('b');
 const attached=await admitUnified(f.env,{pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:digest,title:'The Matrix',year:1999},evidence:await evidenceOf({digest})});
 assert.equal(attached.outcome,'attached',JSON.stringify(attached));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.deepEqual(claims(f.file).map(item=>item.scheme).sort(),['letterboxd','tmdb']);
}
{
 const f=fresh();
 storeAdmission(f.file,{title:'The Matrix',extra:{genres:['Documentary'],genreIds:[99]}});
 const old=await applyDiscoveryAdmission(f.env,{event:'discovery:admission',input:{tmdbId:'603',title:'The Matrix',at:STAMP},now:()=>STAMP});
 assert.equal(old.state,'applied');
 const entry={id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'The Matrix',genres:['Documentary'],genreIds:[99]};
 const next=await admitDiscoveryFilms(f.env,{films:{tmdb_603:entry},written:['tmdb_603'],sweepLimit:5,localizationLimit:0});
 assert.equal(next.refused,1,JSON.stringify(next));
 assert.equal(next.applied,0);
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.equal(JSON.parse(claims(f.file).find(item=>item.scheme==='tmdb').provenance_json).proofDigest,undefined);
 assert.equal(receipts(f.file).some(item=>item.operation_key==='admission:tmdb:603'&&item.state==='applied'),false);
}
{
 const f=fresh();
 storeAdmission(f.file);
 const created=await admitDiscoveryFilms(f.env,{films:{tmdb_603:{id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'The Matrix'}},written:['tmdb_603'],sweepLimit:0,localizationLimit:0});
 assert.equal(created.applied,1,JSON.stringify(created));
 const old=await applyDiscoveryAdmission(f.env,{event:'discovery:admission',input:{tmdbId:'603',title:'The Matrix',at:STAMP},now:()=>STAMP});
 assert.equal(old.state,'noop');
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 assert.equal(typeof JSON.parse(claims(f.file).find(item=>item.scheme==='tmdb').provenance_json).proofDigest,'string');
}
{
 const f=fresh();
 const row=storeAdmission(f.file,{title:'Admitted Title'});
 let fail=true;
 const env={DB:d1Standin(f.file,{exprDepth:100,onBatch:async statements=>{if(fail&&statements.some(item=>/INSERT INTO film \(/.test(item.text)))throw new Error('D1 transport');}})};
 await assert.rejects(applyDiscoveryAdmission(env,{event:'discovery:admission',input:{tmdbId:'603',title:'Admitted Title',at:STAMP},now:()=>STAMP}));
 fail=false;
 await admitDiscoveryMovie(env,row);
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 const settled=await admitDiscoveryFilms(env,{films:{},written:[],now:()=>new Date(Date.now()+120000).toISOString(),sweepLimit:0,localizationLimit:0});
 assert.equal(settled.failed,0,JSON.stringify(settled));
 assert.deepEqual(films(f.file).map(item=>item.id),['film:tmdb:603']);
 const stored=rows(f.file,"SELECT operation,state,error_class FROM canonical_write_receipt ORDER BY created_at");
 const legacy=stored.filter(item=>item.operation==='film_mutation');
 const unified=stored.filter(item=>item.operation==='film_admission'&&item.state==='applied');
 assert.equal(legacy.length,1);
 assert.equal(legacy[0].state,'abandoned');
 assert.notEqual(legacy[0].state,'applied');
 assert.equal(legacy[0].error_class,'content_match_unproven','the old receipt is not marked applied when the Film was written by the unified commit');
 assert.equal(unified.length,1);
}
{
 const f=fresh();
 sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:lb:x',1,NULL,'Kept','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:lb:x','tmdb','603',0,0,'{}');");
 storeAdmission(f.file);
 const out=await admitDiscoveryFilms(f.env,{films:{tmdb_603:{id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'The Matrix'}},written:['tmdb_603'],sweepLimit:0,localizationLimit:0});
 assert.equal(out.refused,1,JSON.stringify(out));
 assert.equal(out.applied,0);
 assert.deepEqual(films(f.file).map(item=>item.id),['film:lb:x']);
 assert.equal(receipts(f.file).some(item=>item.state==='applied'),false);
}
{
 const f=fresh();
 const proof={source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Матрица',originalTitle:'The Matrix',observedAt:'2026-11-25T11:59:00.000Z'};
 storeAdmission(f.file,{title:'Матрица',extra:{titleSource:proof}});
 const out=await admitDiscoveryFilms(f.env,{films:{tmdb_603:{id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'Матрица',titleSource:proof}},written:['tmdb_603'],sweepLimit:0,localizationLimit:0});
 assert.equal(out.applied,1,JSON.stringify(out));
 assert.equal(out.localized,1,JSON.stringify(out));
 assert.equal(films(f.file)[0].original_title,'The Matrix');
 assert.equal(rows(f.file,"SELECT value FROM film_localization_source WHERE film_id='film:tmdb:603'")[0].value,'Матрица');
 const stored=receipts(f.file);
 assert.equal(stored.filter(item=>item.operation==='film_admission'&&item.state==='applied').length,1);
 assert.equal(stored.filter(item=>item.operation==='film_localization_projection'&&item.state==='applied').length,1);
 assert.equal(stored.some(item=>item.operation==='film_mutation'&&item.state==='applied'),false);
}
{
 const f=fresh();
 storeAdmission(f.file);
 const out=await admitDiscoveryFilms(f.env,{films:{tmdb_603:{id:'tmdb_603',tmdbId:'603',canonicalIdentity:'tmdb:603',title:'The Matrix'}},written:['tmdb_603'],deadline:Date.now()-1,sweepLimit:5,localizationLimit:0});
 assert.equal(out.applied,0);
 assert.equal(out.deferred,1);
 assert.equal(films(f.file).length,0);
}

{
 const producer=fs.readFileSync('src/canonical-discovery-admission-producer.js','utf8');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const build=fs.readFileSync('build.mjs','utf8');
 const adapter=fs.readFileSync('src/discovery-unified-admission.js','utf8');
 assert.equal(producer.includes("from './discovery-unified-admission.js'"),true);
 assert.equal(worker.includes('discovery-unified-admission'),false);
 assert.equal(build.includes("scopedImports('src/discovery-unified-admission.js'"),true);
 assert.ok(build.indexOf("scopedImports('src/film-admission-unified.js'")<build.indexOf("scopedImports('src/discovery-unified-admission.js'"));
 assert.equal(/\bfetch\s*\(/.test(adapter),false);
 assert.equal(adapter.includes('mutateFilm('),false);
 assert.equal(adapter.includes("canonical-mutations.js"),false);
 assert.equal(adapter.includes('ORDER BY random()'),true);
 assert.equal(adapter.includes('ORDER BY a.tmdb_id'),false);
 assert.equal(producer.includes('ORDER BY random()'),true);
 assert.equal(adapter.includes('Date.now()>=deadline'),true);
 assert.equal(producer.includes('sweepDiscoveryMovies'),false);
}

console.log('film-admission-tmdb-first: ok');
