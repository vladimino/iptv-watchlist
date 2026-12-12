// AIR-930 provider proof (offline, no production operation): the REAL historical writer, both correction branches and a Personal-planner consumer batch committed through `fenced.commit` -> `DB.batch` on a disposable local workerd D1 (Miniflare)
// built from the current migration chain plus the staged Personal schema, with SYNTHETIC ids. Pattern of scripts/air-826-admission-workerd.mjs (AIR-826): no new infrastructure, no Worker, R2, network or production store.
//   node scripts/air-930-historical-workerd.mjs
// Every scenario runs on a FRESH D1 and prints aggregate counts. The commit hook proves the guarded batch is the one that was hit: a late movement is injected immediately before the batch that carries the hoisted ledger statement.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {world,sql,STAMP,claimSql,filmSql} from '../tests/personal-facts-support.mjs';
import {recordLineage} from '../src/personal-facts.js';
import {planRelationalLetterboxdClaim} from '../src/personal-claim-planner.js';
import * as H from '../src/historical-inferred-claim.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import {applyFilmExternalIds} from '../src/canonical-film-external-ids-producer.js';
import {fenced} from '../src/canonical-mutations.js';

const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const q=v=>v==null?'NULL':"'"+String(v).replace(/'/g,"''")+"'";
const T='2026-12-12T10:00:00.000Z',U='2026-11-01T00:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-930-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const FIX="UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const evidence=({key,film,lid,tmdb,polarity,route,method,root='r',scope=null,scopeKey=null,order=null})=>"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ("+[q(key),q(film),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(tmdb),q(polarity),q(route),q(method),q(sha(root)),q(scope),q(scopeKey),'NULL',q(U),"'live'",q('req-'+key),q(U),order==null?'NULL':order].join(',')+");";
const putDoc=(key,value)=>{const text=JSON.stringify(value);return "DELETE FROM ratings_document WHERE key="+q(key)+";INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ("+q(key)+",0,"+q(text)+",'"+sha(text)+"','"+U+"');";};
const SRC_REF=sha('export-archive'),BASIS=H.COHORT_MARK_BASIS;
// A seeded file: Film tmdb:1 with a stored title/year, the inference-only restriction and the retained Ratings pair (historical scenarios); Films a/b with the Personal lineage of AAA1/5 (Personal scenario).
async function seeded({personal=false}={}){
 const w=world({films:personal?['film:a','film:b']:[]});
 sql(w.file,FIX);
 sql(w.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1',2,'tmdb:1','Title 1','"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:1','tmdb','1',1,0,NULL);INSERT INTO film_metadata (film_id,schema_version,genres_json,payload_json,year,updated_at) VALUES ('film:tmdb:1',1,'[]','{}',2001,'"+U+"');"
  +evidence({key:sha('legacy'),film:'film:tmdb:1',lid:'L1',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'legacy'})
  +putDoc('letterboxd/facts/links.json',{'letterboxd:L1':'lb-L1','tmdb:1':'lb-L1'})
  +putDoc('letterboxd/facts/films/lb-L1.json',{schemaVersion:1,factKey:'lb-L1',links:{letterboxd:'L1',tmdb:'1'},redirectTo:null,migrating:null,inferredPairs:[{kind:'inferred',basis:BASIS,sourceRef:SRC_REF,letterboxd:'L1',tmdb:'1'}]}));
 if(personal){
  sql(w.file,claimSql('film:a','tmdb','5'));
  let n=0;const tick=()=>new Date(Date.parse(STAMP)+(n++)*1000).toISOString();
  await recordLineage(w.env,{legacyKey:'lb-AAA1',filmId:'film:a',now:tick});await recordLineage(w.env,{legacyKey:'tmdb-5',filmId:'film:a',now:tick});
  sql(w.file,evidence({key:sha('pl-restrict'),film:'film:a',lid:'AAA1',tmdb:'5',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'pl'})
   +"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ("+[q(sha('pl-accepted')),q('film:a'),"'letterboxd_lid'","'AAA1'","'same_work'","'tmdb_movie'","'5'","'asserts'","'letterboxd_export_import'","'title_year'",q(sha('pl-basis')),"'historical_inferred_v1'",'NULL','NULL',q(U),"'live'",q('req-pl'),q(U),'NULL'].join(',')+");");
 }
 return w.file;
}
// A disposable workerd D1 over a copy of the seeded sqlite file. `view` is the DB the code under test uses: it counts batches and runs `before` immediately before the FIRST batch that carries the hoisted ledger statement (`hook` proves it was reached).
async function provider(file){
 const persist=path.join(work,'p-'+Math.random().toString(36).slice(2)),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
 const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-930'}}),{resourcePersistencePath:persist}));
 let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
 const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
 walk(path.join(persist,'d1'));fs.copyFileSync(file,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
 mf=make();const RAW=await mf.getD1Database('DB');
 const state={before:null,hook:0,batches:0,big:0};const meta=new WeakMap();
 const DB={prepare:s=>{const p=RAW.prepare(s);return new Proxy(p,{get:(t,k)=>k==='bind'?(...params)=>{const st=t.bind(...params);meta.set(st,{sql:s,params});return st;}:(typeof t[k]==='function'?t[k].bind(t):t[k])});},
  batch:async list=>{state.batches++;const carries=list.some(st=>/WITH RECURSIVE/.test(meta.get(st)?.sql||''));if(carries){state.big++;if(state.before){const f=state.before;state.before=null;state.hook++;await f();}}return RAW.batch(list);}};
 const count=async s=>(await RAW.prepare(s).first())?.n;
 return {DB,RAW,state,count,dispose:()=>mf.dispose()};
}
const report={};const bad=[];
const expect=(name,ok,detail)=>{if(!ok)bad.push(name+(detail?': '+JSON.stringify(detail):''));};
const freezeOf=async()=>{const sealed=await H.sealFreeze({schemaVersion:1,frozenAt:'2026-11-18T00:00:00.000Z',entries:[{letterboxd:'L1',tmdb:'1',kind:'inferred',basis:BASIS,sourceRef:SRC_REF,recordRef:'lb-L1'}]});return {freeze:sealed.freeze,pin:{freezeDigest:sealed.freeze.digest,frozenAt:'2026-11-18T00:00:00.000Z',ruleDigest:await H.ruleDigest()}};};
const write=async(env,fp,extra={})=>H.applyHistoricalInferredClaim(env,{event:'air930:w',now:()=>T,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true,...extra});
const counts=async p=>({claim:await p.count("SELECT count(*) n FROM film_external_id WHERE scheme='letterboxd'"),accepted:await p.count("SELECT count(*) n FROM film_identity_evidence WHERE source_scope='historical_inferred_v1' AND polarity='asserts'"),withdrawals:await p.count("SELECT count(*) n FROM film_identity_evidence WHERE scope_evidence_key IS NOT NULL"),applied:await p.count("SELECT count(*) n FROM canonical_write_receipt WHERE state='applied'")});
const authority=async p=>{const r=await p.RAW.prepare("SELECT (SELECT generation FROM film_person_authority WHERE id=1) AS fp,(SELECT version FROM schema_contract WHERE id=1) AS sv,(SELECT generation FROM owner_review_authority WHERE id=1) AS og,(SELECT writes FROM owner_review_authority WHERE id=1) AS ow").first();return {filmPersonGeneration:r.fp,schemaVersion:r.sv,ownerReviewGeneration:r.og,ownerReviewWrites:String(r.ow)};};
const scenario=async(name,opts,fn)=>{const p=await provider(await seeded(opts));try{report[name]=await fn(p);}catch(error){report[name]={thrown:error.code||error.message};bad.push(name+' threw '+(error.code||error.message));}finally{await p.dispose();}};
const FP=await freezeOf();

// (1) writer: the real batch commits (claim, accepted row, applied receipt) on the provider
await scenario('writer',{},async p=>{const r=await write({DB:p.DB},FP,{approvedPins:await authority(p)});const c=await counts(p);expect('writer',r.state==='written'&&c.claim===1&&c.accepted===1&&c.applied>=1,{r:r.state,c});return {state:r.state,...c,bigBatches:p.state.big};});
// (2) writer: a competing export code lands after the plan -> the guarded commit rolls back whole
await scenario('writerLateCompetitor',{},async p=>{p.state.before=async()=>{await p.RAW.prepare(evidence({key:sha('late'),film:'film:tmdb:1',lid:'B2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'late'}).replace(/;$/,'')).run();};
 const r=await write({DB:p.DB},FP);const c=await counts(p);expect('writerLateCompetitor',p.state.hook===1&&r.state!=='written'&&c.claim===0&&c.accepted===0&&c.applied===0,{r:r.state,reason:r.reason,hook:p.state.hook,c});return {state:r.state,reason:r.reason??null,hookReached:p.state.hook,...c};});
// (3) writer: the Film/Person generation moves after the plan
await scenario('writerMovedAuthority',{},async p=>{p.state.before=async()=>{await p.RAW.prepare("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").run();};
 const r=await write({DB:p.DB},FP,{approvedPins:await authority(p)});const c=await counts(p);expect('writerMovedAuthority',p.state.hook===1&&r.state!=='written'&&c.claim===0&&c.accepted===0&&c.applied===0,{r:r.state,reason:r.reason,hook:p.state.hook,c});return {state:r.state,reason:r.reason??null,hookReached:p.state.hook,...c};});
// (3b) P1.2c recomputed uniqueness: the commit asserts the EXACT year read-set. After the plan a trusted other Film of that year is renamed 'Tilde 1' -> 'Title 1' (same length, same first and last code point: every checksum is unchanged), or an untrusted
// same-title Film becomes a trusted owner (every title unchanged): the pair now has two candidates and the guarded commit must roll back whole.
const RECOMPUTED=async()=>{const sealed=await H.sealFreeze({schemaVersion:1,frozenAt:'2026-11-18T00:00:00.000Z',entries:[{letterboxd:'L1',tmdb:'1',kind:'inferred',basis:BASIS,sourceRef:SRC_REF,recordRef:'lb-L1',raw:{name:'Title 1',year:2001}}]});return {freeze:sealed.freeze,pin:{freezeDigest:sealed.freeze.digest,frozenAt:'2026-11-18T00:00:00.000Z',ruleDigest:await H.ruleDigest()}};};
const otherFilm=(id,title,trusted)=>"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:"+id+"',2,'tmdb:"+id+"','"+title+"','"+U+"');INSERT INTO film_metadata (film_id,schema_version,genres_json,payload_json,year,updated_at) VALUES ('film:tmdb:"+id+"',1,'[]','{}',2001,'"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+id+"','tmdb','"+id+"',"+(trusted?1:0)+",0,NULL);";
for(const [name,seedSql,mutateSql] of [
 ['recomputedSameLengthRename',otherFilm(5,'Tilde 1',true),"UPDATE film SET original_title='Title 1' WHERE id='film:tmdb:5'"],
 ['recomputedUntrustedBecomesTrusted',otherFilm(5,'Title 1',false),"UPDATE film_external_id SET trusted=1 WHERE film_id='film:tmdb:5' AND scheme='tmdb'"],
])await scenario(name,{},async p=>{
 const rawExec=async text=>{for(const part of text.split(';').filter(x=>x.trim()))await p.RAW.prepare(part).run();};
 await rawExec(seedSql);
 const fp=await RECOMPUTED();
 const candidates=async({year})=>({complete:true,ids:['1'],witness:await readYearWitness(p.DB,year)});
 // the positive control: with no late movement the same plan commits
 const control=await H.planHistoricalInferredClaim({DB:p.DB},{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates});
 p.state.before=async()=>{await p.RAW.prepare(mutateSql).run();};
 const r=await write({DB:p.DB},fp,{candidates,approvedPins:await authority(p)});const c=await counts(p);
 expect(name,control.verdict==='pass'&&control.basis==='recomputed'&&p.state.hook===1&&r.state!=='written'&&c.claim===0&&c.accepted===0&&c.applied===0,{control:control.verdict,basis:control.basis,r:r.state,reason:r.reason,hook:p.state.hook,c});
 return {controlVerdict:control.verdict,controlBasis:control.basis,state:r.state,reason:r.reason??null,hookReached:p.state.hook,...c};});
// the correction scenarios start from a WRITTEN claim
const corrected=async(name,fn)=>scenario(name,{},async p=>{const w=await write({DB:p.DB},FP,{approvedPins:await authority(p)});if(w.state!=='written')throw new Error('setup '+w.state);return fn(p,w);});
const CORR=w=>({event:'air930:c',now:()=>T,lid:'L1',tmdb:'1',filmId:'film:tmdb:1',evidenceKey:w.evidenceKey,correctionRef:'owner-approved-1'});
// (4) removal branch: exact withdrawal row, the claim removed, applied receipt, exact replay is a no-op
await corrected('correctionRemoval',async(p,w)=>{const r=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c=await counts(p);const rep=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c2=await counts(p);
 expect('correctionRemoval',r.state==='removed'&&c.claim===0&&c.withdrawals===1&&rep.state==='already'&&JSON.stringify(c)===JSON.stringify(c2),{r:r.state,rep:rep.state,c,c2});return {state:r.state,replay:rep.state,...c};});
// (5) removal branch: an independent proof lands after the plan -> the removal batch fails whole and the claim stays
await corrected('correctionRemovalLateProof',async(p,w)=>{p.state.before=async()=>{await p.RAW.prepare(evidence({key:sha('auth'),film:'film:tmdb:1',lid:'L1',tmdb:'1',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'}).replace(/;$/,'')).run();};
 const r=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c=await counts(p);expect('correctionRemovalLateProof',p.state.hook===1&&!['removed','withdrawn'].includes(r.state)&&c.claim===1&&c.withdrawals===0,{r:r.state,hook:p.state.hook,c});return {state:r.state,hookReached:p.state.hook,...c};});
// (6) independent-proof branch: only the accepted row is withdrawn, the claim stays, exact receipt, replay no-op
await corrected('correctionIndependent',async(p,w)=>{await p.RAW.prepare(evidence({key:sha('auth'),film:'film:tmdb:1',lid:'L1',tmdb:'1',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'}).replace(/;$/,'')).run();
 const r=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c=await counts(p);const rep=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c2=await counts(p);
 expect('correctionIndependent',r.state==='withdrawn'&&c.claim===1&&c.withdrawals===1&&rep.state==='already'&&JSON.stringify(c)===JSON.stringify(c2),{r:r.state,rep:rep.state,c,c2});return {state:r.state,replay:rep.state,...c};});
// (7) independent-proof branch: the independent proof is withdrawn after the plan -> nothing is written
await corrected('correctionIndependentLateWithdrawal',async(p,w)=>{await p.RAW.prepare(evidence({key:sha('auth'),film:'film:tmdb:1',lid:'L1',tmdb:'1',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'}).replace(/;$/,'')).run();
 p.state.before=async()=>{await p.RAW.prepare(evidence({key:sha('wd-auth'),film:'film:tmdb:1',lid:'L1',tmdb:'1',polarity:'refutes',route:'ratings_diary',method:'page_check',root:'wd',scopeKey:sha('auth')}).replace(/;$/,'')).run();};
 const r=await H.correctHistoricalInferredClaim({DB:p.DB},{...CORR(w),approvedPins:await authority(p)});const c=await counts(p);const own=await p.count("SELECT count(*) n FROM film_identity_evidence WHERE scope_evidence_key='"+w.evidenceKey+"'");
 expect('correctionIndependentLateWithdrawal',p.state.hook===1&&!['removed','withdrawn'].includes(r.state)&&own===0&&c.claim===1,{r:r.state,hook:p.state.hook,own,c});return {state:r.state,hookReached:p.state.hook,withdrawalOfAcceptedRow:own,claim:c.claim,applied:c.applied};});
// (8) the Personal consumer: the planner's guards AND hoisted statement composed into the REAL external-ids unit with its receipt (accepted historical pair, no upstream-eligible proof)
await scenario('personalConsumer',{personal:true},async p=>{
 const planned=await planRelationalLetterboxdClaim({DB:p.DB},{lid:'AAA1',tmdb:'5'});
 const stmt=planned.statements[0];
 const unit=()=>({id:'film:a',at:T,schemes:['letterboxd'],addOnly:true,guards:planned.guards,evidence:async()=>({before:[[stmt.sql,stmt.params]],after:[]}),externalIds:[{scheme:'letterboxd',value:'AAA1',trusted:true,conflicting:false,provenance:{source:'personal_claim',adr:246}}]});
 const hold=async()=>{await p.RAW.prepare("INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ('"+sha('pl-withdrawal')+"','film:a','letterboxd_lid','AAA1','same_work','tmdb_movie','5','refutes','owner_action','owner_statement','"+sha('pl-wd')+"','historical_inferred_v1','"+sha('pl-accepted')+"',NULL,'"+U+"','live','req-wd','"+U+"',NULL)").run();};
 const before=await p.count("SELECT count(*) n FROM film_external_id WHERE scheme='letterboxd'");
 expect('personalConsumer',planned.verdict==='pass'&&!!stmt,planned);
 // late withdrawal of the accepted inference lands before the commit -> the whole unit rolls back (no claim, no applied receipt)
 p.state.before=hold;
 let late;try{late=await applyFilmExternalIds({DB:p.DB},{origin:'personal_claim_probe',event:'air930:p1',input:unit(),now:()=>T,noReplay:true});}catch(error){late={thrown:error.code||error.message};}
 const afterLate=await p.count("SELECT count(*) n FROM film_external_id WHERE scheme='letterboxd'");
 expect('personalConsumerLate',p.state.hook===1&&afterLate===before&&!(late.state==='applied'),{late,hook:p.state.hook,afterLate});
 return {planned:planned.verdict,statements:planned.statements.length,guards:planned.guards.length,lateOutcome:late.state??late.thrown,hookReached:p.state.hook,claimsBefore:before,claimsAfterLate:afterLate};});
// (9) the same unit, positive: the claim is added through the guards + hoisted statement + receipt
await scenario('personalConsumerCommit',{personal:true},async p=>{
 const planned=await planRelationalLetterboxdClaim({DB:p.DB},{lid:'AAA1',tmdb:'5'});const stmt=planned.statements[0];
 const r=await applyFilmExternalIds({DB:p.DB},{origin:'personal_claim_probe',event:'air930:p2',input:{id:'film:a',at:T,schemes:['letterboxd'],addOnly:true,guards:planned.guards,evidence:async()=>({before:[[stmt.sql,stmt.params]],after:[]}),externalIds:[{scheme:'letterboxd',value:'AAA1',trusted:true,conflicting:false,provenance:{source:'personal_claim',adr:246}}]},now:()=>T,noReplay:true});
 const claim=await p.count("SELECT count(*) n FROM film_external_id WHERE scheme='letterboxd' AND film_id='film:a'");const applied=await p.count("SELECT count(*) n FROM canonical_write_receipt WHERE state='applied'");
 expect('personalConsumerCommit',r.state==='applied'&&claim===1&&applied>=1,{r:r.state,claim,applied});return {state:r.state,claim,applied};});
console.log(JSON.stringify(report,null,1));
if(bad.length){console.error('FAILED: '+bad.join('; '));process.exit(1);}
console.log('air-930 provider proof ok');
