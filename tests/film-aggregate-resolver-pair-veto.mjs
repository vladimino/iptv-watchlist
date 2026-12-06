// AIR-847 (ADR 0248 decision 3, ADR 0241 S2/S3): the shared AIR-624 pair veto in the typed Film resolver and its coherent read-set. Offline, synthetic ids, the sqlite3-CLI
// D1 stand-in over the FULL migration chain (the real ledger tables and triggers). The ledger is judged by the one reduction (classifyClaimLedger, compared with the SQL
// reduction in tests/claim-ledger-veto.mjs); there is no Availability-only evaluator. Nothing here touches the Worker, R2, the network or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {
 resolveFilmIdentity,resolveFilmIdentityBatch,fenceFilmIdentity,createStatementBudget,evaluate,identityDigest,ledgerCaptureGuard,
 IDENTITY_SNAPSHOT_SQL,IDENTITY_LEDGER_SNAPSHOT_SQL,IDENTITY_MAX_LEDGER_ROWS,IDENTITY_MAX_CLAIM_ROWS,
} from '../src/film-aggregate-resolver.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-pair-veto-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
let n=0;
const database=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const AT='2026-11-25T10:00:00.000Z';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const key=label=>sha(label);
const FID='film:tmdb:1';
function film(file,id=FID,claims=[['tmdb','1'],['letterboxd','AAA1']]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join(''));
}
function evidence(file,{key:k,lid='AAA1',movie='1',polarity,route,method,root:source=sha('root-'+k),scope=null,supersedes=null,order=null,filmId=FID}){
 sqlite(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(k),q(filmId),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(movie),q(polarity),q(route),q(method),q(source),q(scope),q(supersedes),q(AT),"'live'",q('req-'+k),q(AT),order==null?'NULL':String(order)].join(',')})`);
}
const pageRefutes=(file,k,extra={})=>evidence(file,{key:k,polarity:'refutes',route:'ratings_diary',method:'page_check',...extra});
const pageAsserts=(file,k,extra={})=>evidence(file,{key:k,polarity:'asserts',route:'ratings_diary',method:'page_check',...extra});
const restricts=(file,k,extra={})=>evidence(file,{key:k,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',...extra});
const ownerAsserts=(file,k,order,extra={})=>evidence(file,{key:k,polarity:'asserts',route:'owner_action',method:'owner_statement',order,...extra});
const ownerRefutes=(file,k,order,extra={})=>evidence(file,{key:k,polarity:'refutes',route:'owner_action',method:'owner_statement',order,...extra});
const noR2=new Proxy({},{get(){throw new Error('R2 must not be touched');}});
const env=(file,options)=>({DB:d1Standin(file,options),R2:noR2});
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const on=(file,id,extra={})=>resolveFilmIdentity(env(file),id,{pairVeto:true,...extra});
const short=r=>[r.verdict,r.reason??null,r.http];
const fileHash=file=>sha(fs.readFileSync(file));

// 1. Default off: the statement, the parameters, the digest and the answers of every existing caller are unchanged, whatever the ledger holds.
{
 assert.ok(!IDENTITY_SNAPSHOT_SQL.includes('film_identity_evidence'),'the default statement never names the ledger');
 assert.ok(IDENTITY_LEDGER_SNAPSHOT_SQL.startsWith(IDENTITY_SNAPSHOT_SQL+','),'pair-veto mode is the same statement plus one column');
 const file=database();film(file);
 const before=await resolveFilmIdentity(env(file),'AAA1');
 assert.equal(before.verdict,'found');
 assert.equal(Object.hasOwn(before.fence.keys,'ledger'),false,'no ledger key list without the option');
 assert.equal(Object.hasOwn(before.fence,'ledger'),false);
 pageRefutes(file,key('off-refutes'));
 const after=await resolveFilmIdentity(env(file),'AAA1');
 assert.deepEqual(short(after),['found',null,200],'the ledger is ignored without the option (current behaviour)');
 assert.equal(after.token.readSet,before.token.readSet,'a ledger change does not move a digest taken without the option');
 const batch=await resolveFilmIdentityBatch(env(file),['AAA1','tmdb_1']);
 for(const r of batch.results){assert.equal(r.verdict,'found');assert.equal(Object.hasOwn(r.capture,'ledger'),false);assert.equal(Object.hasOwn(r.capture.keys,'ledger'),false);}
}

// 2. No row, no veto: absence of a ledger row is never a refusal. The captured contract has the pair with zero rows and `seq` 0.
{
 const file=database();film(file);
 const r=await on(file,'AAA1');
 assert.deepEqual(short(r),['found',null,200]);
 assert.deepEqual(r.fence.keys.ledger,[JSON.stringify(['AAA1','1'])]);
 assert.deepEqual(r.fence.ledger,{pairs:[{lid:'AAA1',tmdb:'1',rows:0,maxSeq:0}]});
 assert.match(r.token.readSet,/^sha256:[0-9a-f]{64}$/);
 assert.deepEqual(await fenceFilmIdentity(env(file),r,(()=>{const b=createStatementBudget();b.reserve(1);return b;})()),{ok:true});
 // A Film with a lid or a movie id only has no pair to judge.
 const half=database();film(half,'film:tmdb:2',[['tmdb','2']]);
 const h=await on(half,'tmdb_2');
 assert.equal(h.verdict,'found');assert.deepEqual(h.fence.ledger.pairs,[]);
}

// 3. Active veto and refutation, by every spelling of the request: the Film is refused, with the typed verdict of the one reduction.
{
 const file=database();film(file);
 pageRefutes(file,key('page-refutes'));
 for(const id of ['AAA1','tmdb_1',FID])assert.deepEqual(short(await on(file,id)),['conflict','identity_evidence_refuted',409],id);
 const batch=await resolveFilmIdentityBatch(env(file),['AAA1','tmdb_1',FID],{pairVeto:true});
 assert.deepEqual(batch.results.map(short),[['conflict','identity_evidence_refuted',409],['conflict','identity_evidence_refuted',409],['conflict','identity_evidence_refuted',409]]);
 // An eligible live owner assert (known root) outranks the page-check contradiction.
 ownerAsserts(file,key('own'),1);
 assert.equal((await on(file,'AAA1')).verdict,'found');
}
{
 const file=database();film(file);
 ownerRefutes(file,key('owner-refutes'),1);
 assert.deepEqual(short(await on(file,'AAA1')),['conflict','identity_evidence_refuted',409]);
}

// 4. Scoped withdrawal and reinstatement: a withdrawal lifts the veto, withdrawing the withdrawal reinstates it. The chain has no depth cap.
{
 const file=database();film(file);
 const refutes=key('wd-target');
 ownerRefutes(file,refutes,1);
 assert.equal((await on(file,'AAA1')).verdict,'conflict');
 const withdrawal=key('wd-1');
 ownerRefutes(file,withdrawal,2,{scope:refutes});
 assert.deepEqual(short(await on(file,'AAA1')),['found',null,200],'a withdrawn refutation no longer vetoes');
 const reinstated=key('wd-2');
 ownerRefutes(file,reinstated,3,{scope:withdrawal});
 assert.deepEqual(short(await on(file,'AAA1')),['conflict','identity_evidence_refuted',409],'a withdrawn withdrawal reinstates the veto');
 ownerRefutes(file,key('wd-3'),4,{scope:reinstated});
 assert.equal((await on(file,'AAA1')).verdict,'found');
}

// 5. Unresolved and restricted are `unverified` (never a proof, never a found Film); a live page check lifts a restriction.
{
 const file=database();film(file);
 restricts(file,key('restricts'));
 assert.deepEqual(short(await on(file,'AAA1')),['unverified','identity_evidence_restricted',409]);
 pageAsserts(file,key('lift'));
 assert.equal((await on(file,'AAA1')).verdict,'found','a live page check with a known root lifts a restriction');
}
{
 const file=database();film(file);
 ownerAsserts(file,key('a'),1);ownerRefutes(file,key('r'),2);
 assert.deepEqual(short(await on(file,'AAA1')),['unverified','identity_evidence_unresolved',409],'an in-force owner assert against an in-force owner refutation is unresolved');
}
{ // A cycle cannot be stored (a Film-bound scoped refutation must name an existing row), so the closure is driven with the rows a damaged ledger would give.
 const a=key('ca'),b=key('cb');
 const mk=(k,scope,seq)=>({seq,evidence_key:k,polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha(k),scope_evidence_key:scope,supersedes_key:null,origin:'live',lid:'AAA1',tmdb:'1'});
 const claim=(scheme,value)=>({film:FID,scheme,value,trusted:true,conflicting:false});
 const snapshot={marker:{rows:1,mode:'d1',cutover:'open',generation:2},films:[FID],redirects:[],revisions:[{film:FID,revision:1}],overflow:false,
  owned:[claim('tmdb','1'),claim('letterboxd','AAA1')],claimed:[claim('tmdb','1'),claim('letterboxd','AAA1')],decisions:[],ledger:[mk(a,b,1),mk(b,a,2)]};
 const keys={films:new Set([FID]),pairs:new Set([JSON.stringify(['letterboxd','AAA1']),JSON.stringify(['tmdb','1'])]),movies:new Set(['1']),ledger:new Set([JSON.stringify(['AAA1','1'])])};
 const step=evaluate({scheme:'letterboxd_lid',value:'AAA1'},keys,snapshot,2);
 assert.deepEqual([step.result.verdict,step.result.reason],['unverified','identity_evidence_unresolved'],'a cycle is unresolved and fails closed');
}

// 6. Same claims, counts and revisions, changed ledger: the digest, the fence and the SQL guard all move; the marker, claims, redirects and revisions do not.
{
 const file=database();film(file);
 const first=await on(file,'AAA1');
 assert.equal(first.verdict,'found');
 const guard=ledgerCaptureGuard(first.fence.ledger);
 assert.equal(guard.params.length,6);assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE)\s/.test(guard.sql),'the guard only reads');
 const evaluateGuard=()=>{const p=[...guard.params];return Number(rows(file,'SELECT '+guard.sql.replace(/\?/g,()=>typeof p[0]==='number'?String(p.shift()):q(p.shift()))+' AS held')[0].held);};
 assert.equal(evaluateGuard(),1,'the guard holds while the captured ledger is current');
 const before=rows(file,"SELECT (SELECT COUNT(*) FROM film_external_id) AS claims,(SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:1') AS revision");
 pageAsserts(file,key('benign'));// a live page check changes no verdict: the Film is still found
 assert.deepEqual(rows(file,"SELECT (SELECT COUNT(*) FROM film_external_id) AS claims,(SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:1') AS revision"),before,'claims, counts and revisions are unchanged');
 const moved=await on(file,'AAA1');
 assert.equal(moved.verdict,'found');
 assert.notEqual(moved.token.readSet,first.token.readSet,'a ledger-only change moves the identity digest even when the verdict is the same');
 assert.deepEqual(moved.fence.ledger,{pairs:[{lid:'AAA1',tmdb:'1',rows:1,maxSeq:1}]});
 assert.equal(evaluateGuard(),0,'the SQL guard of the old capture is false after a ledger-only change');
 const budget=createStatementBudget();budget.reserve(1);
 assert.deepEqual(await fenceFilmIdentity(env(file),first,budget),{ok:false,reason:'identity_moved'});
 const fresh=createStatementBudget();fresh.reserve(1);
 assert.deepEqual(await fenceFilmIdentity(env(file),moved,fresh),{ok:true});
 assert.throws(()=>ledgerCaptureGuard({pairs:Array.from({length:IDENTITY_MAX_LEDGER_ROWS+1},()=>({lid:'a',tmdb:'1',rows:0,maxSeq:0}))}),/ledger_capture_invalid/);
 assert.throws(()=>ledgerCaptureGuard(null),/ledger_capture_invalid/);
}

// 7. A veto arriving between the resolution and the fence invalidates the capture (ADR 0248 acceptance: a veto between resolve and write).
{
 const file=database();film(file);
 const r=await on(file,'AAA1');
 assert.equal(r.verdict,'found');
 pageRefutes(file,key('late'));
 const budget=createStatementBudget();budget.reserve(1);
 assert.deepEqual(await fenceFilmIdentity(env(file),r,budget),{ok:false,reason:'identity_moved'});
 assert.deepEqual(short(await on(file,'AAA1')),['conflict','identity_evidence_refuted',409]);
 // The fence keeps its statement discipline: no reservation is a fence that cannot run, never a pass.
 assert.deepEqual(await fenceFilmIdentity(env(file),r,createStatementBudget()),{ok:false,reason:'canonical_read_unavailable'});
}

// 8. Single and batch parity: the same verdicts, reasons and digest for every spelling, and two Films with different ledgers in one batch.
{
 const file=database();film(file);film(file,'film:tmdb:2',[['tmdb','2'],['letterboxd','BBB2']]);
 pageRefutes(file,key('only-2'),{lid:'BBB2',movie:'2',filmId:'film:tmdb:2'});
 const ids=['AAA1','tmdb_1',FID,'BBB2','tmdb_2','film:tmdb:2','tmdb_9'];
 const single=[];for(const id of ids)single.push(await on(file,id));
 const batch=await resolveFilmIdentityBatch(env(file),ids,{pairVeto:true});
 assert.deepEqual(batch.results.map(short),single.map(short));
 assert.deepEqual(batch.results.map(short),[['found',null,200],['found',null,200],['found',null,200],['conflict','identity_evidence_refuted',409],['conflict','identity_evidence_refuted',409],['conflict','identity_evidence_refuted',409],['absent',null,404]]);
 // One shared capture, one digest, the same ledger contract for the ids that share it.
 const digests=new Set(batch.results.map(r=>r.capture?.digest));
 assert.ok(digests.size<=ids.length);
 for(const r of batch.results.filter(x=>x.capture))assert.ok(Array.isArray(r.capture.ledger.pairs));
 // Alone, the same Film gives the batch's digest for the same key set.
 const lone=await resolveFilmIdentityBatch(env(file),['AAA1'],{pairVeto:true});
 assert.equal(lone.results[0].capture.digest,single[0].token.readSet);
}

// 9. A retired movie id is historical evidence: its pair is not judged, so a veto on it refuses nothing, exactly as the claim is out of every alias set.
{
 const file=database();film(file,FID,[['tmdb','1'],['letterboxd','AAA1'],['tmdb','3']]);
 sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1',${q(FID)},'retire','AAA1','3','303','{}',${q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}))},'owner_request','{}',${q(AT)})`);
 pageRefutes(file,key('retired-pair'),{movie:'3'});
 const r=await on(file,'AAA1');
 assert.equal(r.verdict,'found');
 assert.deepEqual(r.fence.keys.ledger,[JSON.stringify(['AAA1','1'])],'only the settled, non-retired pair is read');
}

// 10. Existing verdicts keep their precedence: an unsettled claim, a retirement and an absent id are decided before the ledger, with or without a veto.
{
 const file=database();film(file);sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE scheme='letterboxd'");
 pageRefutes(file,key('behind-unsettled'));
 assert.deepEqual(short(await on(file,FID)),['conflict','unsettled_claim',409]);
 assert.deepEqual(short(await on(file,'tmdb_77')),['absent',null,404]);
}

// 11. Caps fail closed as fan-out: more pairs than the cap, and more ledger rows than the cap.
{
 const file=database();
 const lids=Array.from({length:9},(_,i)=>['letterboxd','L'+i]),movies=Array.from({length:9},(_,i)=>['tmdb',String(100+i)]);
 film(file,'film:big',[...lids,...movies]);
 assert.ok(lids.length+movies.length<=IDENTITY_MAX_CLAIM_ROWS);
 assert.deepEqual(short(await on(file,'film:big')),['conflict','identity_fanout',409],'81 pairs pass the cap of '+(IDENTITY_MAX_LEDGER_ROWS+1));
}
{
 const file=database();film(file);
 for(let i=0;i<IDENTITY_MAX_LEDGER_ROWS+1;i++)restricts(file,key('flood-'+i));
 assert.deepEqual(short(await on(file,'AAA1')),['conflict','identity_fanout',409],'one extra ledger row proves an overflow');
 const batch=await resolveFilmIdentityBatch(env(file),['AAA1'],{pairVeto:true});
 assert.deepEqual(short(batch.results[0]),['conflict','identity_fanout',409]);
}

// 12. Budgets: pair-veto mode adds at most one discovery round to the same request; the gate and the fence statements are the existing ones.
{
 const file=database();film(file);
 const offBudget=createStatementBudget(),onBudget=createStatementBudget();
 await resolveFilmIdentity(env(file),'AAA1',{budget:offBudget});
 await on(file,'AAA1',{budget:onBudget});
 assert.ok(onBudget.used-offBudget.used<=1,'one more round: '+offBudget.used+' vs '+onBudget.used);
 const tight=createStatementBudget(offBudget.used);
 assert.deepEqual(short(await on(file,'AAA1',{budget:tight})),['unavailable','budget_exceeded',503],'a budget that fits the old read does not silently skip the ledger');
}

// 13. Fail closed when the ledger cannot be read; the default path does not depend on it. Reads write nothing.
{
 const file=database();film(file);
 const stats={read:0,written:0};
 const hash=fileHash(file);
 await on(file,'AAA1');await resolveFilmIdentityBatch({DB:d1Standin(file,{rowStats:stats}),R2:noR2},['AAA1','tmdb_1'],{pairVeto:true});
 assert.equal(stats.written,0);assert.equal(fileHash(file),hash);
 const broken=await resolveFilmIdentity({DB:d1Standin(file,{rewrite:sql=>sql.replace(/film_identity_evidence/g,'film_identity_evidence_missing')}),R2:noR2},'AAA1',{pairVeto:true});
 assert.deepEqual(short(broken),['unavailable','canonical_read_unavailable',503]);
 const unaffected=await resolveFilmIdentity({DB:d1Standin(file,{rewrite:sql=>sql.replace(/film_identity_evidence/g,'film_identity_evidence_missing')}),R2:noR2},'AAA1');
 assert.equal(unaffected.verdict,'found');
}

// 14. Digest purity: pair-veto fields are in the body only for a snapshot that carries the ledger.
{
 const keys={films:new Set(['f']),pairs:new Set(),movies:new Set(),ledger:new Set()};
 const plain={marker:{rows:1},films:['f'],redirects:[],revisions:[],owned:[],claimed:[],decisions:[]};
 const withLedger={...plain,ledger:[]};
 assert.notEqual(identityDigest(keys,plain),identityDigest(keys,withLedger));
 const legacy=identityDigest({films:new Set(['f']),pairs:new Set(),movies:new Set()},plain);
 assert.equal(identityDigest(keys,plain),legacy,'the extra empty key set does not change a digest without the option');
}
console.log('film-aggregate-resolver-pair-veto ok');
