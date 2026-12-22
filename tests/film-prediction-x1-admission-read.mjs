import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-896 / ADR 0245 node X1: acceptance of the delivered indexed admission read, and a pinned
// measurement of the ordered discovery time P5 needs. Point-identity regressions use the full
// migration chain. The historical gap and the cost probe use the schema prefix through 0073
// (digest-pinned): a later migration that adds a discovery-time column must not fail these
// negatives and is not certified by them. No new reader, no schema, no migration number, no
// production read or write, no network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {IDENTITY_SNAPSHOT_SQL,createStatementBudget,resolveFilmIdentity} from '../src/film-aggregate-resolver.js';
import {planRefusalRow} from '../src/identity-evidence-refusal.js';
import {provenAbsentOf,readClaimState,readRefusalState,readRelationProof} from '../src/identity-evidence-state.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air-896-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
let n=0;
function database(){const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;}
// The gap was measured against the chain that ended at 0073. The digest fails closed if that prefix
// changes, which is a reason to re-verify the historical claim, not to slide the pin forward.
const PINNED_CUTOFF='0073_personal_facts_g1_candidate.sql';
const PINNED_DIGEST='71e078b247cd0ec9c2b66a27922cb29ba44b8425d71e97d48b333ebc7f774cc1';
const pinnedFiles=chain.filter(name=>name<=PINNED_CUTOFF);
assert.equal(pinnedFiles.at(-1),PINNED_CUTOFF);
assert.deepEqual(pinnedFiles,chain.slice(0,pinnedFiles.length));
const pinnedSql=pinnedFiles.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
assert.equal(crypto.createHash('sha256').update(pinnedSql).digest('hex'),PINNED_DIGEST);
const pinnedSchema=path.join(root,'pinned.sqlite');
sqlite(pinnedSchema,pinnedSql);
let pinnedCount=0;
function pinnedDatabase(){const file=path.join(root,'p-'+(pinnedCount++)+'.sqlite');fs.copyFileSync(pinnedSchema,file);return file;}
const AT='2026-12-13T12:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
function film(file,id,claims=[]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const redirect=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
let request=0;
const retire=(file,filmId,movie,tv,lid)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r${request++}',${q(filmId)},'retire',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request','{}',${q(AT)})`);
const noR2=new Proxy({},{get(){throw new Error('R2 must not be touched');}});
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const env=(file,options)=>{const seen=[];const DB=d1Standin(file,{...options,onQuery:async text=>{seen.push(text);if(options?.onQuery)await options.onQuery(text);}});return {DB,R2:noR2,calls:DB.calls,seen};};
const planOf=(file,text)=>{const out=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});assert.equal(out.status,0,out.stderr);return out.stdout.split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');};
const stepsOf=(file,text)=>{const out=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text+';\n',encoding:'utf8',maxBuffer:1<<26});if(out.status!==0)throw new Error(out.stderr);const found=/VM-steps:\s*(\d+)/.exec(String(out.stdout));assert.ok(found,out.stdout);return Number(found[1]);};
const counts=(file)=>rows(file,"SELECT (SELECT COUNT(*) FROM film) AS films,(SELECT COUNT(*) FROM film_external_id) AS claims,(SELECT COUNT(*) FROM film_redirect) AS redirects,(SELECT COUNT(*) FROM film_identity_evidence) AS evidence,(SELECT COUNT(*) FROM tmdb_retirement_decision) AS retirements,(SELECT COUNT(*) FROM discovery_admission) AS admissions")[0];
const sqliteVersion=rows(schema,'SELECT sqlite_version() AS v')[0].v;

// --- Point identity: one canonical Film, both external keys, the forward redirect and the inverse index ---
{
 const file=database();
 film(file,'film:tmdb:7',[['tmdb','7'],['letterboxd','lid7']]);
 film(file,'film:old:7');redirect(file,'film:old:7','film:tmdb:7');
 sqlite(file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_7','k',1,4.5,1,1,"+q(AT)+")");
 const before=JSON.stringify(counts(file));
 const world=env(file);
 const byId=await resolveFilmIdentity(world,'film:tmdb:7');
 const byTmdb=await resolveFilmIdentity(world,'tmdb_7');
 const byLid=await resolveFilmIdentity(world,'lid7');
 const byOld=await resolveFilmIdentity(world,'film:old:7');
 assert.deepEqual([byId.verdict,byId.filmId,byId.redirectedFrom],['found','film:tmdb:7',[]]);
 assert.deepEqual([byTmdb.verdict,byTmdb.filmId],[ 'found','film:tmdb:7']);
 assert.deepEqual([byLid.verdict,byLid.filmId],[ 'found','film:tmdb:7']);
 assert.deepEqual([byOld.verdict,byOld.filmId,byOld.redirectedFrom],['redirected','film:tmdb:7',['film:old:7']]);
 assert.equal(byTmdb.filmId,byLid.filmId,'both alias directions name the same survivor');
 const veto=await resolveFilmIdentity(env(file),'tmdb_7',{pairVeto:true});
 assert.equal(veto.verdict,'found','a missing ledger row is not a refusal');
 assert.ok(Array.isArray(veto.fence.ledger.pairs));
 assert.equal(JSON.stringify(counts(file)),before,'the reads write nothing');
 assert.ok(world.seen.length>0&&world.seen.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),world.seen.map(text=>text.slice(0,40)).join('\n'));
 assert.ok(world.seen.every(text=>!/\b(ratings_view|ratings_document|ratings_domain_authority|actual_rating|personal_rating_history)\b/i.test(text)),'no ratings table is read');
 const one=env(file);
 await resolveFilmIdentity(one,'tmdb_7');
 assert.ok(one.calls.queries<=8&&one.calls.queries>=4,'bounded statements for one film: '+one.calls.queries);
 console.log('AIR-896 one-film statements '+one.calls.queries);
 const inverse=planOf(file,"SELECT from_id FROM film_redirect WHERE to_film_id='film:tmdb:7'");
 const forward=planOf(file,"SELECT to_film_id FROM film_redirect WHERE from_id='film:old:7'");
 assert.ok(inverse.some(line=>/film_redirect_by_target/.test(line)),inverse.join('\n'));
 assert.ok(forward.some(line=>/SEARCH film_redirect USING (COVERING )?INDEX sqlite_autoindex_film_redirect_1|PRIMARY KEY/.test(line))||forward.some(line=>/SEARCH film_redirect/.test(line)),forward.join('\n'));
 assert.deepEqual(rows(file,"SELECT from_id FROM film_redirect WHERE to_film_id='film:tmdb:7'").map(row=>row.from_id),['film:old:7']);
}

// --- Typed states: absent, unverified, conflict, retired, cycle, held, moved, budget ---
{
 const file=database();
 film(file,'film:tmdb:7',[['tmdb','7'],['letterboxd','lid7']]);
 assert.deepEqual([(await resolveFilmIdentity(env(file),'film:none:1')).verdict,(await resolveFilmIdentity(env(file),'tmdb_404')).verdict,(await resolveFilmIdentity(env(file),'no-such-lid')).verdict],['absent','absent','absent']);
 film(file,'film:quiet:1',[['letterboxd','quiet',0,0]]);
 assert.deepEqual([(await resolveFilmIdentity(env(file),'quiet')).verdict,(await resolveFilmIdentity(env(file),'quiet')).reason],['unverified','untrusted_only']);
 film(file,'film:other:1',[['letterboxd','lid7',0,1]]);
 assert.deepEqual([(await resolveFilmIdentity(env(file),'lid7')).verdict,(await resolveFilmIdentity(env(file),'lid7')).reason],['conflict','competing_owner']);
 const retired=database();
 film(retired,'film:tmdb:9',[['tmdb','9'],['letterboxd','lid9']]);retire(retired,'film:tmdb:9','9','9000','lid9');
 assert.deepEqual([(await resolveFilmIdentity(env(retired),'tmdb_9')).verdict,(await resolveFilmIdentity(env(retired),'tmdb_9')).reason],['retired','tmdb_retired']);
 assert.equal((await resolveFilmIdentity(env(retired),'lid9')).verdict,'found','the lid of a retired movie id still names the Film');
 const cycled=database();
 film(cycled,'film:a:1');film(cycled,'film:b:1');redirect(cycled,'film:a:1','film:b:1');redirect(cycled,'film:b:1','film:a:1');
 assert.deepEqual([(await resolveFilmIdentity(env(cycled),'film:a:1')).verdict,(await resolveFilmIdentity(env(cycled),'film:a:1')).reason],['cycle','redirect_cycle']);
 const held=database();
 film(held,'film:tmdb:7',[['tmdb','7']]);
 sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 assert.deepEqual([(await resolveFilmIdentity(env(held),'film:tmdb:7')).verdict,(await resolveFilmIdentity(env(held),'film:tmdb:7')).reason],['unavailable','film_person_held']);
 const moved=database();
 film(moved,'film:tmdb:7',[['tmdb','7']]);
 let shifted=false;
 const movedEnv=env(moved,{onQuery:text=>{
  if(!shifted&&text.includes('AS films')){
   shifted=true;
   sqlite(moved,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1");
  }
 }});
 const movedResult=await resolveFilmIdentity(movedEnv,'film:tmdb:7');
 assert.deepEqual([movedResult.verdict,movedResult.reason],['unavailable','identity_moved']);
 assert.equal(shifted,true);
 const poor=database();
 film(poor,'film:tmdb:7',[['tmdb','7']]);
 assert.equal((await resolveFilmIdentity({DB:d1Standin(poor),R2:noR2},'film:tmdb:7',{budget:createStatementBudget(2)})).reason,'budget_exceeded');
}

// --- Refusal and relation proof are typed evidence, not a Film and not proven absence ---
{
 const file=database();
 const world=env(file);
 const none=await readRefusalState(world,{proposition:{scheme:'tmdb_movie',id:'603'}});
 assert.equal(none.state,'none_recorded');assert.equal(none.current,false);
 assert.equal((await readRefusalState(world,{proposition:{scheme:'film',id:'1'}})).state,'invalid');
 assert.throws(()=>provenAbsentOf({proposition:{scheme:'tmdb_movie',id:'603'},ruleVersion:'any',observedAt:AT,digest:'ab'.repeat(32)}),error=>error.reason==='proven_absent_rule_not_enabled');
 const proof=await readRelationProof(world,{lid:'lid7',tmdb:'7'});
 assert.equal(proof.state,'unknown');assert.equal(proof.reason,'no_eligible_proof');
 const before=JSON.stringify(counts(file));
 const claim=await readClaimState(world,{lid:'lid7',tmdb:'7'});
 assert.notEqual(claim.state,'verified');
 assert.equal(JSON.stringify(counts(file)),before,'claim and proof reads mint nothing');
 assert.ok(world.seen.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)));
 const plan=await planRefusalRow({proposition:{scheme:'tmdb_movie',id:'603'},answerClass:'refused',digest:'cd'.repeat(32),ruleVersion:'refusal-v1',observedAt:AT,route:'watchlist_admission',sourceScope:'epoch:1'});
 sqlite(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,source_scope,observed_at,origin,request_id,recorded_at,answer_class,rule_version) VALUES ("
  +[q(plan.evidenceKey),'NULL',q('tmdb_movie'),q('603'),q('lookup_answer'),q(plan.row.polarity),q(plan.row.route),q(plan.row.method),q(plan.row.sourceRoot),q(plan.row.sourceScope),q(AT),q('live'),q('r-air896'),q(AT),q(plan.row.answerClass),q(plan.row.ruleVersion)].join(',')+")");
 const recorded=await readRefusalState(env(file),{proposition:{scheme:'tmdb_movie',id:'603'}});
 assert.equal(recorded.state,'recorded');assert.equal(recorded.current,false);assert.equal(recorded.validity,'unproven');
 assert.equal(recorded.observations.length,1);assert.equal(recorded.observations[0].answerClass,'refused');
 const after=counts(file);
 const again=await readRefusalState(env(file),{proposition:{scheme:'tmdb_movie',id:'603'}});
 assert.equal(again.state,'recorded');
 assert.equal(JSON.stringify(counts(file)),JSON.stringify(after),'reading a recorded refusal writes nothing');
}

// --- The snapshot statement is an indexed one-film read ---
{
 const file=database();
 const params=['["film:tmdb:7"]','["film:tmdb:7"]','["film:tmdb:7"]','["film:tmdb:7"]','65','[["tmdb","7"],["letterboxd","lid7"]]','65','["7"]','65'];
 let i=0;const text=IDENTITY_SNAPSHOT_SQL.replace(/\?/g,()=>{const value=params[i++];return /^\d+$/.test(value)?value:q(value);});
 assert.equal(i,params.length);
 const plan=planOf(file,text);
 const scans=plan.filter(line=>/^SCAN /.test(line)&&!/json_each|^SCAN j\b|SCAN CONSTANT ROW|^SCAN \(subquery-\d+\)$/.test(line));
 assert.deepEqual(scans,[],plan.join('\n'));
 for(const index of ['film_external_id_by_scheme_value','tmdb_retirement_decision_movie'])assert.ok(plan.some(line=>line.includes(index)),index+'\n'+plan.join('\n'));
 assert.ok(plan.some(line=>/SEARCH film USING (COVERING )?INDEX sqlite_autoindex_film_1|SEARCH film USING PRIMARY KEY|SEARCH film /.test(line)),plan.join('\n'));
}

// --- Ordered discoveredAt on the pinned 0073 prefix. These negatives are not applied to the moving chain. ---
{
 const file=pinnedDatabase();
 const columns=table=>rows(file,"SELECT name FROM pragma_table_info("+q(table)+")").map(row=>row.name);
 for(const table of ['film','discovery_admission','film_lid_admission','catalog_enrichment_member']){
  assert.equal(columns(table).some(name=>/discovered/i.test(name)),false,table+' columns: '+columns(table).join(','));
 }
 const indexes=rows(file,"SELECT tbl_name,name,sql FROM sqlite_master WHERE type='index' AND tbl_name IN ('film','discovery_admission','film_lid_admission','catalog_enrichment_member')");
 assert.equal(indexes.some(row=>/discovered/i.test(row.sql||'')),false,JSON.stringify(indexes));
 film(file,'film:a',[['tmdb','1'],['letterboxd','lidA']]);
 film(file,'film:b',[['tmdb','2'],['letterboxd','lidB']]);
 film(file,'film:c',[['tmdb','3']]);
 film(file,'film:d',[['tmdb','4']]);
 film(file,'film:e',[['tmdb','5']]);
 const admit=(id,tmdb,key,payload)=>sqlite(file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES (${q(key)},${q(tmdb)},'movie',${q('tmdb:'+tmdb)},NULL,NULL,1,'current',${q(JSON.stringify(payload))})`);
 admit('film:a','1','tmdb_1',{id:'tmdb_1',discoveredAt:'2026-03-01T00:00:00.000Z'});
 admit('film:b','2','film:b',{id:'film:b',discoveredAt:'2026-05-01T00:00:00.000Z'});
 admit('film:c','3','film:c',{id:'film:c',discoveredAt:'not-a-time'});
 admit('film:e','5','film:e',{id:'film:e',title:'no discovery time'});
 const ms=value=>{const parsed=Date.parse(value);return parsed||0;};
 const oracle=['film:b','film:a','film:c','film:d','film:e'].map(id=>{
  const payload={ 'film:a':'2026-03-01T00:00:00.000Z','film:b':'2026-05-01T00:00:00.000Z','film:c':'not-a-time','film:d':undefined,'film:e':undefined};
  return {id,discovered_ms:ms(payload[id])};
 }).sort((a,b)=>b.discovered_ms-a.discovered_ms||a.id.localeCompare(b.id,'en'));
 assert.deepEqual(oracle.map(row=>row.id),['film:b','film:a','film:c','film:d','film:e']);
 assert.deepEqual(oracle.filter(row=>row.discovered_ms===0).map(row=>row.id),['film:c','film:d','film:e'],'invalid, absent and missing are one zero class, ordered by id');
 const joined=rows(file,"SELECT f.id AS id, json_extract(d.payload_json,'$.discoveredAt') AS discovered_at FROM film f LEFT JOIN discovery_admission d ON d.film_id=f.id ORDER BY f.id").map(row=>row.id+':'+row.discovered_at);
 assert.deepEqual(joined,['film:a:null','film:b:2026-05-01T00:00:00.000Z','film:c:not-a-time','film:d:null','film:e:null'],'the discovery row of film:a is keyed tmdb_1, so the canonical join loses March');
 const byJson=rows(file,"SELECT film_id AS id FROM discovery_admission ORDER BY json_extract(payload_json,'$.discoveredAt') DESC, film_id").map(row=>row.id);
 assert.deepEqual(byJson[0],'film:c','a string DESC puts the invalid token ahead of the ISO times');
 assert.ok(!byJson.includes('film:d'),'a film with no discovery row is not in the discovery scan');
 assert.notDeepEqual(byJson,oracle.map(row=>row.id));
 const point=planOf(file,"SELECT payload_json FROM discovery_admission WHERE film_id='film:b'");
 assert.ok(point.some(line=>/SEARCH discovery_admission USING (COVERING )?INDEX sqlite_autoindex_discovery_admission_1|PRIMARY KEY|SEARCH discovery_admission/.test(line)),point.join('\n'));
 assert.equal(rows(file,"SELECT film_id FROM discovery_admission WHERE film_id='film:b'").length,1,'a point lookup is one row');
 const jsonPlan=planOf(file,"SELECT film_id FROM discovery_admission ORDER BY json_extract(payload_json,'$.discoveredAt') DESC, film_id");
 assert.ok(jsonPlan.some(line=>/SCAN discovery_admission/.test(line))&&jsonPlan.some(line=>/USE TEMP B-TREE FOR ORDER BY/.test(line)),jsonPlan.join('\n'));
 const lid=(lid,id,at)=>sqlite(file,`INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,proof_digest,checked_at,redirect_status,page_status) VALUES (${q(lid)},${q(id)},'watchlist_admission',${q(at)},${q('admission:lid:'+lid)},1,${q('https://letterboxd.com/film/'+lid+'/')},${q(lid)},${q('/film/'+lid+'/')},${q(lid)},'film','absent','complete','Title',${q('ab'.repeat(32))},${q(at)},302,200)`);
 lid('lidA','film:a','2026-06-01T00:00:00.000Z');
 lid('lidB','film:b','2026-01-01T00:00:00.000Z');
 const byAdmitted=rows(file,"SELECT film_id AS id FROM film_lid_admission ORDER BY admitted_at DESC, film_id").map(row=>row.id);
 assert.deepEqual(byAdmitted,['film:a','film:b']);
 assert.notDeepEqual(byAdmitted,['film:b','film:a'],'admitted_at is not discoveredAt');
 sqlite(file,"INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ('film:a','discovery','2020-01-01T00:00:00.000Z','a'),('film:b','discovery','2024-01-01T00:00:00.000Z','b')");
 const byMember=rows(file,"SELECT film_id AS id FROM catalog_enrichment_member ORDER BY admitted_at DESC, film_id").map(row=>row.id);
 assert.deepEqual(byMember,['film:b','film:a']);
 assert.notDeepEqual(byMember,byAdmitted,'membership admitted_at is a third clock');
 // NULL is not 0 for a keyset seek, even though both sort last under DESC.
 sqlite(file,"CREATE TABLE fx_clock (film_id TEXT PRIMARY KEY, discovered_ms INTEGER)");
 sqlite(file,"INSERT INTO fx_clock (film_id,discovered_ms) VALUES ('film:b',"+ms('2026-05-01T00:00:00.000Z')+"),('film:a',"+ms('2026-03-01T00:00:00.000Z')+"),('film:c',NULL),('film:d',NULL),('film:e',0)");
 const cursor=ms('2026-03-01T00:00:00.000Z');
 const plainSeek=rows(file,"SELECT film_id AS id FROM fx_clock WHERE discovered_ms < "+cursor+" OR (discovered_ms = "+cursor+" AND film_id > 'film:a') ORDER BY discovered_ms DESC, film_id").map(row=>row.id);
 const coalesced=rows(file,"SELECT film_id AS id FROM fx_clock WHERE COALESCE(discovered_ms,0) < "+cursor+" OR (COALESCE(discovered_ms,0) = "+cursor+" AND film_id > 'film:a') ORDER BY COALESCE(discovered_ms,0) DESC, film_id").map(row=>row.id);
 assert.deepEqual(plainSeek,['film:e'],'a nullable index seek drops the unknown times');
 assert.deepEqual(coalesced,['film:c','film:d','film:e'],'the zero fallback keeps unknown times, ordered by id');
}

// --- Cost on the pinned prefix. A flat first page is not a bounded continuation of the P5 disjunction. ---
{
 const measured={};
 const expr='COALESCE(fx_discovered_ms,0)';
 const interesting=lines=>lines.filter(line=>/SCAN |SEARCH |USE TEMP B-TREE/.test(line));
 for(const size of [400,4000]){
  const file=pinnedDatabase();
  sqlite(file,`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${size})
    INSERT INTO film (id,contract_version,updated_at) SELECT 'film:n:'||printf('%05d',i),1,'2026-12-13T00:00:00.000Z' FROM n`);
  sqlite(file,`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${size})
    INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json)
    SELECT 'film:n:'||printf('%05d',i), printf('%d',i), 'movie', 'tmdb:'||i, NULL, NULL, 1, 'current',
      json_object('id','film:n:'||printf('%05d',i),'discoveredAt',strftime('%Y-%m-%dT%H:%M:%fZ',(1700000000+i),'unixepoch'))
    FROM n`);
  const jsonOrder="SELECT film_id FROM discovery_admission ORDER BY json_extract(payload_json,'$.discoveredAt') DESC, film_id";
  measured[size]={jsonOrder:stepsOf(file,jsonOrder),jsonPage:stepsOf(file,jsonOrder+' LIMIT 100')};
  if(size===4000){
   const plan=planOf(file,jsonOrder+' LIMIT 100');
   assert.ok(plan.some(line=>/SCAN discovery_admission/.test(line))&&plan.some(line=>/USE TEMP B-TREE FOR ORDER BY/.test(line)),plan.join('\n'));
   assert.equal(plan.some(line=>/USING INDEX/.test(line)&&/discovery/.test(line)),false,plan.join('\n'));
  }
  const unique=Math.floor(size*0.6),sharedEnd=Math.floor(size*0.8);
  sqlite(file,'ALTER TABLE film ADD COLUMN fx_discovered_ms INTEGER');
  sqlite(file,'ALTER TABLE film ADD COLUMN fx_sort_ms INTEGER');
  sqlite(file,`UPDATE film SET fx_discovered_ms=CASE
      WHEN CAST(substr(id,8) AS INTEGER)<=${unique} THEN (2000000000000-CAST(substr(id,8) AS INTEGER)*1000)
      WHEN CAST(substr(id,8) AS INTEGER)<=${sharedEnd} THEN 1500000000000
      WHEN CAST(substr(id,8) AS INTEGER)%2=0 THEN 0 ELSE NULL END,
    fx_sort_ms=CASE
      WHEN CAST(substr(id,8) AS INTEGER)<=${unique} THEN (2000000000000-CAST(substr(id,8) AS INTEGER)*1000)
      WHEN CAST(substr(id,8) AS INTEGER)<=${sharedEnd} THEN 1500000000000 ELSE 0 END`);
  sqlite(file,'CREATE INDEX fx_air896_discovery_order ON film (COALESCE(fx_discovered_ms, 0) DESC, id)');
  sqlite(file,'CREATE INDEX fx_air896_sort_key ON film (fx_sort_ms DESC, id)');
  const oracle=rows(file,`SELECT id, ${expr} AS ms FROM film ORDER BY ${expr} DESC, id`);
  const accepted=oracle.map(row=>({id:row.id,ms:Number(row.ms)})).sort((a,b)=>b.ms-a.ms||a.id.localeCompare(b.id,'en')).map(row=>row.id);
  assert.deepEqual(oracle.map(row=>row.id),accepted,'the coalesced order is the accepted discoveredAt order');
  const zeroClass=oracle.filter(row=>Number(row.ms)===0).map(row=>row.id);
  const zeroRows=rows(file,"SELECT id FROM film WHERE fx_discovered_ms IS NULL OR fx_discovered_ms=0 ORDER BY id").map(row=>row.id);
  assert.deepEqual(zeroClass,zeroRows,'NULL and a stored 0 are one class, ordered by id');
  assert.ok(zeroClass.length>1);
  const walk=sqlFor=>{
   const got=[];
   let cursor=null;
   for(let guard=0;guard<size+2;guard++){
    const page=rows(file,sqlFor(cursor));
    if(!page.length)break;
    for(const row of page)got.push(row.id);
    const last=page[page.length-1];
    cursor={id:last.id,ms:Number(last.ms)};
    if(page.length<100)break;
   }
   return got;
  };
  const exprPage=cursor=>cursor
   ?`SELECT id, ${expr} AS ms FROM film WHERE ${expr} < ${cursor.ms} OR (${expr} = ${cursor.ms} AND id > ${q(cursor.id)}) ORDER BY ${expr} DESC, id LIMIT 100`
   :`SELECT id, ${expr} AS ms FROM film ORDER BY ${expr} DESC, id LIMIT 100`;
  const providerPage=cursor=>{
   const pred=cursor?` WHERE discovered_ms < ${cursor.ms} OR (discovered_ms = ${cursor.ms} AND film_id > ${q(cursor.id)})`:'';
   return `WITH admission AS (SELECT id AS film_id, ${expr} AS discovered_ms FROM film) SELECT film_id AS id, discovered_ms AS ms FROM admission${pred} ORDER BY discovered_ms DESC, film_id LIMIT 100`;
  };
  assert.deepEqual(walk(exprPage),accepted,'expression-index disjunction continues with no gap and no duplicate');
  assert.deepEqual(walk(providerPage),accepted,'the provider-shaped disjunction continues with no gap and no duplicate');
  const at=offset=>{const row=oracle[offset];return {id:row.id,ms:Number(row.ms)};};
  const points={early:at(99),midUnique:at(Math.floor(unique/2)),denseMid:at(unique+40),zeroStart:at(sharedEnd-1),zeroTail:at(size-30)};
  const take=(label,text)=>{measured[size][label]={steps:stepsOf(file,text),plan:interesting(planOf(file,text))};};
  take('first',exprPage(null));
  for(const [label,cursor] of Object.entries(points))take('or_'+label,exprPage(cursor));
  take('lowerZero',`SELECT id FROM film WHERE ${expr} < ${points.zeroStart.ms} ORDER BY ${expr} DESC, id LIMIT 100`);
  take('eqDense',`SELECT id FROM film WHERE ${expr} = ${points.denseMid.ms} AND id > ${q(points.denseMid.id)} ORDER BY ${expr} DESC, id LIMIT 100`);
  const bare=cursor=>`SELECT id FROM film WHERE fx_sort_ms < ${cursor.ms} OR (fx_sort_ms = ${cursor.ms} AND id > ${q(cursor.id)}) ORDER BY fx_sort_ms DESC, id LIMIT 100`;
  take('bareZeroStart',bare(points.zeroStart));
  take('bareZeroTail',bare(points.zeroTail));
  take('provZeroStart',providerPage(points.zeroStart));
 }
 const steps=key=>[measured[400][key].steps,measured[4000][key].steps];
 const flat=key=>{const [small,large]=steps(key);assert.ok(large<small*2&&small<large*2,key+' is not flat across catalog size: '+small+' '+large);};
 const grew=key=>{const [small,large]=steps(key);assert.ok(large>small*3,key+' did not grow with the equal class: '+small+' '+large);};
 assert.ok(measured[4000].jsonOrder>measured[400].jsonOrder*3,'JSON order steps grew: '+measured[400].jsonOrder+' '+measured[4000].jsonOrder);
 flat('first');flat('or_early');flat('or_midUnique');flat('lowerZero');
 grew('or_zeroStart');grew('or_zeroTail');grew('eqDense');grew('bareZeroStart');grew('bareZeroTail');grew('provZeroStart');
 assert.ok(measured[4000].or_zeroStart.steps>measured[4000].or_early.steps*3,'an early unique page does not price the zero-class boundary');
 const firstPlan=measured[4000].first.plan.join('\n');
 assert.ok(/SCAN /.test(firstPlan)&&/fx_air896_discovery_order/.test(firstPlan),firstPlan);
 assert.equal(/SEARCH /.test(firstPlan),false,firstPlan);
 assert.ok(measured[4000].lowerZero.plan.some(line=>/SEARCH /.test(line)&&/fx_air896_discovery_order/.test(line)),measured[4000].lowerZero.plan.join('\n'));
 assert.ok(measured[4000].eqDense.plan.some(line=>/USE TEMP B-TREE FOR ORDER BY/.test(line)),measured[4000].eqDense.plan.join('\n'));
 const fresh=pinnedDatabase();
 const freshColumns=rows(fresh,"SELECT name FROM pragma_table_info('film')").map(row=>row.name);
 assert.equal(freshColumns.includes('fx_discovered_ms')||freshColumns.includes('fx_sort_ms'),false);
 assert.equal(rows(fresh,"SELECT name FROM sqlite_master WHERE name IN ('fx_air896_discovery_order','fx_air896_sort_key')").length,0);
 console.log('AIR-896 measurements sqlite '+sqliteVersion+' '+JSON.stringify(measured));
}
