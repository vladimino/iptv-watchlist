// AIR-624 (ADR 0184 amendment, option B): the claim planner's ledger veto, offline, synthetic ids only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SRC=path.resolve('src');
const load=name=>import(pathToFileURL(path.join(SRC,name)).href);
const {planLetterboxdClaim,applyLetterboxdClaim}=await load('canonical-letterboxd-claim.js');
const {claimLedgerGuard,classifyClaimLedger}=await load('claim-ledger-veto.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-claim-ledger-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const template=path.join(root,'template.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
let n=0;
function database(){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY).status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 assert.equal(sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1").status,0);
 return file;
}
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const FID='film:tmdb:1';
const U='2026-11-01T00:00:00.000Z';
const T='2026-11-20T10:00:00.000Z';
const envOf=(file,options)=>({DB:d1Standin(file,options)});
function seed(file){
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID+"',2,'tmdb:1','Kept Title','"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','tmdb','1',1,0,NULL);").status,0);
 const key='tmdb-1',text=JSON.stringify({schemaVersion:1,factKey:key,links:{letterboxd:'AAA1',tmdb:'1'},redirectTo:null,migrating:null});
 const index=JSON.stringify({'letterboxd:AAA1':key,'tmdb:1':key});
 assert.equal(sqlite(file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('AAA1','"+key+"',NULL,NULL,1,0,'"+U+"'),('tmdb_1','"+key+"',NULL,NULL,1,0,'"+U+"');INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/links.json',0,"+q(index)+",'"+sha(index)+"','"+U+"'),('letterboxd/facts/films/"+key+".json',0,"+q(text)+",'"+sha(text)+"','"+U+"');").status,0);
}
function evidence(file,{key,kind='letterboxd_lid',value='AAA1',relation='same_work',objectKind='tmdb_movie',objectValue='1',polarity,route,method,root='root-live',scope=null,supersedes=null,origin='live',order=null,film=FID}){
 const run=origin==='reconstruction'?"'run-1','record-1'":'NULL,NULL';
 const at=origin==='live'?"'"+U+"'":'NULL';
 const sql="INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("+[q(key),q(film),q(kind),q(value),q(relation),q(objectKind),q(objectValue),q(polarity),q(route),q(method),q(root),q(scope),q(supersedes),at,q(origin),run,q('req-'+key),q(U),order==null?'NULL':String(order)].join(',')+")";
 const result=sqlite(file,sql);
 if(result.status!==0)throw new Error(result.stderr||sql);
}
const key=label=>sha(label);
const plan=file=>planLetterboxdClaim(envOf(file),{lid:'AAA1',tmdb:'1'});

{ // the guard boolean matches the pure classification on an empty ledger, and a pass still writes
 const file=database();seed(file);
 const guard=claimLedgerGuard('AAA1','1');
 assert.equal(one(file,'SELECT '+guard.sql.replaceAll('?',()=>{const v=guard.params.shift();return q(v);})),1);
 assert.equal(classifyClaimLedger([]),null);
 const out=await applyLetterboxdClaim(envOf(file),{event:'cohort:empty',now:()=>T,lid:'AAA1',tmdb:'1'});
 assert.equal(out.state,'written');
}

{ // restricts blocks; a live page_check of the same proposition lifts; a short code does not
 const file=database();seed(file);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('archive')});
 let seen=await plan(file);
 assert.equal(seen.verdict,'not_proved');assert.equal(seen.reason,'identity_evidence_restricted');
 evidence(file,{key:key('short'),kind:'letterboxd_short_code',polarity:'asserts',route:'letterboxd_rated_archive',method:'page_check',root:sha('archive-page')});
 seen=await plan(file);
 assert.equal(seen.reason,'identity_evidence_restricted');
 evidence(file,{key:key('page'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('page')});
 evidence(file,{key:key('page2'),polarity:'asserts',route:'watchlist_admission',method:'page_check',root:sha('page')});
 seen=await plan(file);
 assert.equal(seen.verdict,'pass');assert.equal(seen.reason,'proved');
}

{ // reconstructed, null root, known_alias and title methods do not lift
 const file=database();seed(file);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 evidence(file,{key:key('rec'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('p'),origin:'reconstruction'});
 assert.equal((await plan(file)).reason,'identity_evidence_restricted');
 evidence(file,{key:key('null'),polarity:'asserts',route:'unknown',method:'page_check',root:null,origin:'reconstruction'});
 assert.equal((await plan(file)).reason,'identity_evidence_restricted');
}

{
 assert.equal(classifyClaimLedger([{evidence_key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',source_root:sha('a'),scope_evidence_key:null,supersedes_key:null,origin:'live'},{evidence_key:key('k'),polarity:'asserts',route:'discovery_scan',method:'known_alias',source_root:sha('obs'),source_scope:'known_epg_alias',scope_evidence_key:null,supersedes_key:null,origin:'live'},{evidence_key:key('u'),polarity:'asserts',route:'discovery_scan',method:'known_alias',source_root:sha('obs2'),source_scope:null,scope_evidence_key:null,supersedes_key:null,origin:'live'}]).reason,'identity_evidence_restricted');
}

{ // verified contradiction is conflict; an arbitrary refutes is not; short code is not; eligible owner assert outranks it and can lift
 const file=database();seed(file);
 evidence(file,{key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('other')});
 assert.deepEqual(await plan(file).then(p=>({verdict:p.verdict,reason:p.reason})),{verdict:'conflict',reason:'identity_evidence_refuted'});
 evidence(file,{key:key('owner'),polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('intent'),order:2});
 assert.equal((await plan(file)).verdict,'pass');
}

{
 const ignored=classifyClaimLedger([{evidence_key:key('odd'),polarity:'refutes',route:'ratings_diary',method:'title_year',source_root:sha('x'),scope_evidence_key:null,supersedes_key:null,origin:'live'}]);
 assert.equal(ignored,null);
 const file=database();seed(file);
 evidence(file,{key:key('sc'),kind:'letterboxd_short_code',polarity:'refutes',route:'letterboxd_rated_archive',method:'page_check',root:sha('sc')});
 assert.equal((await plan(file)).verdict,'pass');
}

{ // reconstructed or null-root owner assert does not outrank a contradiction and does not lift
 const base=[{evidence_key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',source_root:sha('c'),scope_evidence_key:null,supersedes_key:null,origin:'live'}];
 assert.equal(classifyClaimLedger([...base,{evidence_key:key('ra'),polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:sha('i'),scope_evidence_key:null,supersedes_key:null,origin:'reconstruction',source_order:3}]).reason,'identity_evidence_refuted');
 assert.equal(classifyClaimLedger([...base,{evidence_key:key('na'),polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:null,scope_evidence_key:null,supersedes_key:null,origin:'live',source_order:4}]).reason,'identity_evidence_refuted');
 const file=database();seed(file);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 evidence(file,{key:key('ra'),polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('i'),origin:'reconstruction',order:3});
 assert.equal((await plan(file)).reason,'identity_evidence_restricted');
}

{ // owner refutes stays conflict despite an ineligible assert and a non-owner assert; eligible plus owner refutes is unresolved even with source_order
 const refutes={evidence_key:key('or'),polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha('rej'),scope_evidence_key:null,supersedes_key:null,origin:'live',source_order:1};
 const weak={evidence_key:key('p'),polarity:'asserts',route:'ratings_diary',method:'page_check',source_root:sha('p'),scope_evidence_key:null,supersedes_key:null,origin:'live'};
 const bad={evidence_key:key('ra'),polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:sha('i'),scope_evidence_key:null,supersedes_key:null,origin:'reconstruction',source_order:9};
 assert.equal(classifyClaimLedger([refutes,weak,bad]).reason,'identity_evidence_refuted');
 const eligible={...bad,evidence_key:key('ok'),origin:'live',source_order:8,source_root:sha('live-intent')};
 assert.equal(classifyClaimLedger([refutes,eligible]).reason,'identity_evidence_unresolved');
}

{ // a scoped withdrawal removes only the named row, including a forward reference; it does not refute the proposition
 const file=database();seed(file);
 const target=key('assign');
 evidence(file,{key:target,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('assign'),order:1});
 evidence(file,{key:key('wd'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('revoke'),scope:target,order:2});
 assert.equal(classifyClaimLedger([{evidence_key:key('wd'),polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha('revoke'),scope_evidence_key:target,supersedes_key:null,origin:'live'},{evidence_key:target,polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:sha('assign'),scope_evidence_key:null,supersedes_key:null,origin:'live'}]),null);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 assert.equal((await plan(file)).reason,'identity_evidence_restricted');
 evidence(file,{key:key('page'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('page')});
 assert.equal((await plan(file)).verdict,'pass');
}

{ // a reconstructed owner refutes still refuses; a candidate_for row and absence do not
 const file=database();seed(file);
 assert.equal((await plan(file)).verdict,'pass');
 evidence(file,{key:key('cand'),kind:'discovery_observation',value:'title|2001',relation:'candidate_for',polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('obs'),objectKind:'tmdb_movie',objectValue:'1',order:1,film:null});
 assert.equal((await plan(file)).verdict,'pass');
 evidence(file,{key:key('rr'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('hist'),origin:'reconstruction',order:4});
 assert.equal((await plan(file)).reason,'identity_evidence_refuted');
}

{ // decision 2 refusals keep their reason; already is unchanged; a redirect is not retargeted
 const file=database();seed(file);
 const inferred=JSON.stringify({schemaVersion:1,factKey:'tmdb-1',links:{letterboxd:'AAA1',tmdb:'1'},identity:{kind:'inferred'},redirectTo:null,migrating:null});
 assert.equal(sqlite(file,"UPDATE ratings_document SET body="+q(inferred)+",etag='"+sha(inferred)+"' WHERE key='letterboxd/facts/films/tmdb-1.json'").status,0);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 assert.equal((await plan(file)).reason,'ratings_link_inferred');
 const held=database();seed(held);
 assert.equal(sqlite(held,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','letterboxd','AAA1',1,0,'{\"source\":\"ratings_alias_bridge\",\"tmdb\":\"1\",\"adr\":\"0184\"}')").status,0);
 evidence(held,{key:key('r2'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('c')});
 const already=await plan(held);
 assert.equal(already.verdict,'pass');assert.equal(already.already,true);
 const redirected=database();seed(redirected);
 assert.equal(sqlite(redirected,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:9',2,'tmdb:9','Other','"+U+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FID+"','film:tmdb:9','"+U+"')").status,0);
 evidence(redirected,{key:key('r3'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 assert.equal((await plan(redirected)).reason,'film_redirected');
}

{ // a ledger read failure throws and is not a verdict
 const file=database();seed(file);
 const env=envOf(file);
 const real=env.DB.prepare.bind(env.DB);
 env.DB.prepare=sql=>{if(/FROM film_identity_evidence/.test(sql)&&/letterboxd_lid/.test(sql))throw new Error('D1_ERROR: ledger down');return real(sql);};
 await assert.rejects(()=>planLetterboxdClaim(env,{lid:'AAA1',tmdb:'1'}),error=>error.code==='film_person_unavailable');
}

{ // the batch guard, not the earlier read: a restricts that appears before the claim batch writes no claim and is not a pass; a short-code row still commits
 const blocked=database();seed(blocked);let step=0;
 const env=envOf(blocked,{onBatch:async()=>{step++;if(step===1)evidence(blocked,{key:key('late'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('late')});}});
 let result=null;
 try{result=await applyLetterboxdClaim(env,{event:'cohort:race',now:()=>T,lid:'AAA1',tmdb:'1'});}catch(error){assert.equal(error.code,'film_person_precondition');}
 assert.ok(!result||result.state!=='written');
 assert.equal(one(blocked,"SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd'"),0);
 assert.equal((await plan(blocked)).reason,'identity_evidence_restricted');
 const kept=database();seed(kept);step=0;
 const env2=envOf(kept,{onBatch:async()=>{step++;if(step===1)evidence(kept,{key:key('late-short'),kind:'letterboxd_short_code',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('late')});}});
 const written=await applyLetterboxdClaim(env2,{event:'cohort:short',now:()=>T,lid:'AAA1',tmdb:'1'});
 assert.equal(written.state,'written');
}
