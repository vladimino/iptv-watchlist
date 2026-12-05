// AIR-823 / ADR 0241 slice S3 (DORMANT): the typed evidence family and reader (src/identity-evidence-typed.js), offline, on the REAL migrations (a sqlite D1 stand-in), synthetic ids only. No Worker, network, R2 or production.
// Two layers, labelled so nobody reads one as the other:
//  - REAL SCHEMA (the migrations in this repository, nothing added): the verified path, withdrawal and reinstatement, supersession, a conflict, a historical / reconstructed row that is not promoted, an absent or half-present typed
//    family answering `unavailable` (fail closed), read-only behaviour and parity with the S2 commit's own eligibility functions.
//  - DRAFT SCHEMA CONTRACT (`applyDraftContract`, TEST ONLY): the minimal delta of docs/reference/data/d1-schema.md (three nullable columns and the widened shape / unbound triggers). It is NOT a migration and is applied to nothing. It only
//    lets the reader's refusal SQL, the planner's key and the persistence statement run against the real table until the separate inert migration card delivers the contract. S3 is not complete until that migration passes these fixtures.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readClaimLedgerEligibleProof,readClaimLedgerVeto} from '../src/claim-ledger-veto.js';
import {ANSWER_CLASSES,CONFLICT_CLASSES,ENABLED_ABSENCE_RULES,REFUSAL_CLASSES,UNSETTLED_CLASSES,authorizesAbsenceMint,classifyAnswer,planTypedEvidence,readTypedEvidence,refusalValidity,typedEvidenceStatement,typedFamilySchema} from '../src/identity-evidence-typed.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-typed-evidence-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const U='2026-11-25T10:00:00.000Z';
const FID='film:tmdb:603';

// TEST ONLY. The draft contract: the three columns, and the two shape triggers read from the real schema and widened by the one route and the one method of the family (and an unbound row of that family).
function applyDraftContract(file,{columns=true,triggers=true}={}){
 const trigger=name=>rows(file,"SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+name+"'")[0].sql;
 if(columns)sqlite(file,TYPEDCOLS);
 if(!triggers)return;
 const shape=trigger('film_identity_evidence_insert_shape').replace("'known_alias')","'known_alias', 'reverse_lookup')").replace("'unknown')","'unknown', 'tmdb_first_admission')");
 const bound=trigger('film_identity_evidence_film_bound').replace("NOT (NEW.relation = 'candidate_for'","NOT ((NEW.relation = 'exists' AND NEW.source_scope = 'letterboxd_resolution' AND NEW.route IN ('tmdb_first_admission', 'owner_action')) OR NEW.relation = 'candidate_for'").replace("IN ('discovery_scan', 'owner_action'))","IN ('discovery_scan', 'owner_action'))");
 assert.notEqual(shape,trigger('film_identity_evidence_insert_shape'),'the shape trigger was widened');
 assert.notEqual(bound,trigger('film_identity_evidence_film_bound'),'the unbound trigger was widened');
 sqlite(file,'DROP TRIGGER film_identity_evidence_insert_shape;'+shape+';DROP TRIGGER film_identity_evidence_film_bound;'+bound+';');
}
const TYPEDCOLS="ALTER TABLE film_identity_evidence ADD COLUMN answer_class TEXT;ALTER TABLE film_identity_evidence ADD COLUMN rule_version TEXT;ALTER TABLE film_identity_evidence ADD COLUMN coverage_version TEXT;";

let copies=0;
const fresh=({draft=false,schema}={})=>{
 const file=path.join(root,'t-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(draft)applyDraftContract(file);
 if(schema)applyDraftContract(file,schema);
 return {file,db:d1Standin(file)};
};
let seqKey=0;
// A legacy ledger row on the real schema (the same shape the claim ledger tests write); the key is any unique 64-hex.
function legacy(file,{lid='Ab1',tmdb='603',polarity='asserts',route='ratings_diary',method='page_check',root:rootValue='root-live',scope=null,supersedes=null,origin='live',key}={}){
 const evidenceKey=key||sha('legacy-'+(seqKey++));
 const run=origin==='reconstruction'?"'run-1','record-1'":'NULL,NULL';
 sqlite(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at) VALUES ("
  +[q(evidenceKey),q(FID),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(tmdb),q(polarity),q(route),q(method),q(origin==='live'?rootValue:null),q(scope),q(supersedes),q(origin==='live'?U:null),q(origin),run.split(',')[0],run.split(',')[1],"'req-1'",q(U)].join(',')+');');
 return evidenceKey;
}
const ownerRefute=(file,target,opts={})=>legacy(file,{polarity:'refutes',route:'owner_action',method:'owner_statement',scope:target,root:'owner-root',...opts});
const typed=async(db,file,input,{requestId='typed-1'}={})=>{
 const plan=await planTypedEvidence(input);
 const statement=typedEvidenceStatement(plan,{requestId,at:U});
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+statement.sql.replace(/\?/g,()=>q(statement.params.shift()))+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return plan;
};
const D=sha('answer-1');
const base={sourceId:'603',answerClass:'policy_video',observedAt:'2026-11-25T11:00:00.000Z',ruleVersion:'refusal-1',coverageVersion:'cov-1',answerDigest:D};
const read=(db,conditions)=>readTypedEvidence(db,{sourceId:'603',conditions});
const dump=file=>JSON.stringify(rows(file,'SELECT * FROM film_identity_evidence ORDER BY seq'));

// ---- the pure model -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 assert.deepEqual([...ANSWER_CLASSES].sort(),[...REFUSAL_CLASSES,...CONFLICT_CLASSES,...UNSETTLED_CLASSES].sort());
 for(const c of REFUSAL_CLASSES)assert.deepEqual({...classifyAnswer(c)},{state:'refused',persist:true});
 for(const c of CONFLICT_CLASSES)assert.deepEqual({...classifyAnswer(c)},{state:'conflict',persist:true});
 for(const c of UNSETTLED_CLASSES)assert.deepEqual({...classifyAnswer(c)},{state:'unresolved',persist:false},c+': timeout, 429, 403, challenge, 404, pending import and unreadable are never persisted proof');
 assert.throws(()=>classifyAnswer('not_a_class'),error=>error.code==='typed_evidence_invalid','an unknown class is refused, never defaulted');
 assert.equal(authorizesAbsenceMint(),false);
 assert.deepEqual([...ENABLED_ABSENCE_RULES],[],'no proof rule is enabled');
 for(const c of UNSETTLED_CLASSES)await assert.rejects(planTypedEvidence({...base,answerClass:c}),error=>error.code==='typed_evidence_invalid',c+': a temporary answer stays at the source and has no typed row');
 const a=await planTypedEvidence(base);
 const again=await planTypedEvidence({...base});
 assert.equal(a.evidenceKey,again.evidenceKey,'replay of one observation is one key');
 for(const [field,value] of [['answerClass','policy_adult'],['ruleVersion','refusal-2'],['coverageVersion','cov-2'],['answerDigest',sha('answer-2')],['sourceId','604']])assert.notEqual((await planTypedEvidence({...base,[field]:value})).evidenceKey,a.evidenceKey,field+' is part of the exact key');
 assert.equal(a.row.relation,'exists');assert.equal(a.row.objectKind,null);assert.equal(a.row.polarity,'restricts');assert.equal(a.row.origin,'live');
 for(const bad of [{sourceId:'0603'},{sourceId:'x'},{scheme:'letterboxd_lid'},{observedAt:'yesterday'},{ruleVersion:''},{coverageVersion:undefined},{answerDigest:'abc'},{polarity:'refutes'}])await assert.rejects(planTypedEvidence({...base,...bad}),error=>error.code==='typed_evidence_invalid',JSON.stringify(bad));
 // validity is computed from the proof and the present conditions, never stored
 const row={polarity:'restricts',ruleVersion:'refusal-1',coverageVersion:'cov-1'};
 assert.deepEqual({...refusalValidity(row,{coverageVersion:'cov-1'})},{status:'valid',reasons:[]});
 assert.equal(refusalValidity(row,{}).status,'unknown','no evidence of coverage is unknown, not valid');
 assert.deepEqual([...refusalValidity(row,{}).reasons],['unknown_coverage']);
 assert.deepEqual([...refusalValidity(row,{coverageVersion:'cov-2'}).reasons],['coverage_changed']);
 assert.deepEqual([...refusalValidity(row,{coverageVersion:'cov-1',knownRules:['refusal-2']}).reasons],['rule_changed']);
 assert.deepEqual([...refusalValidity(row,{coverageVersion:'cov-1',tmdbType:'tv'}).reasons],['reclassified']);
 assert.deepEqual([...refusalValidity(row,{coverageVersion:'cov-1',ownerRequest:true}).reasons],['owner_request']);
 assert.deepEqual([...refusalValidity(row,{coverageVersion:'cov-1',verifiedRelation:true}).reasons],['verified_relation']);
 assert.equal(refusalValidity({...row,polarity:'asserts'},{coverageVersion:'cov-1'}).status,'invalid','an absence assertion has no enabled rule');
 assert.ok(refusalValidity({...row,polarity:'asserts'},{coverageVersion:'cov-1'}).reasons.includes('absence_rule_not_enabled'));
}

// ---- REAL SCHEMA: no typed family installed -------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const f=fresh();
 assert.equal(await typedFamilySchema(f.db),'absent');
 const empty=await read(f.db);
 assert.equal(empty.state,'unavailable','the family cannot be read without its schema: fail closed, never "no refusal"');
 assert.equal(empty.reason,'typed_family_schema_absent');assert.equal(empty.authorizesAbsenceMint,false);
 // verified needs no new schema
 const key=legacy(f.file);
 const v=await read(f.db);
 assert.equal(v.state,'verified');assert.equal(v.lid,'Ab1');assert.equal(v.authorizesAbsenceMint,false);
 // S2 guard parity: the reader decides verified with the very functions the unified commit asserts with
 assert.equal(await readClaimLedgerVeto(f.db,{lid:'Ab1',tmdb:'603'}),null);
 assert.equal(await readClaimLedgerEligibleProof(f.db,{lid:'Ab1',tmdb:'603'}),true);
 // a half-present contract is inconsistent and equally fails closed
 for(const schema of [{columns:true,triggers:false},{columns:false,triggers:true}]){
  const g=fresh({schema:{columns:schema.columns,triggers:schema.triggers}});
  assert.equal(await typedFamilySchema(g.db),'inconsistent',JSON.stringify(schema));
  const out=await read(g.db);assert.equal(out.state,'unavailable');assert.equal(out.reason,'typed_family_schema_inconsistent');
 }
 void key;
}

// ---- REAL SCHEMA: the verified path, withdrawal, supersession, conflicts, history -----------------------------------------------------------------------------------------------------------------------
{
 const f=fresh({draft:true});
 assert.equal(await typedFamilySchema(f.db),'ready');
 assert.equal((await read(f.db)).state,'missing','no row of the proposition at all is `missing`, which is not absence');
 const proof=legacy(f.file);
 assert.equal((await read(f.db)).state,'verified');
 // a scoped owner withdrawal of the only proof: no longer verified; the reader never promotes a withdrawn proof
 const withdrawal=ownerRefute(f.file,proof);
 let out=await read(f.db);
 assert.equal(out.state,'unknown');assert.equal(out.reason,'pair_not_proven');
 // reinstatement: the withdrawal is itself withdrawn, the proof is in force again (the same reduction the veto uses)
 const reinstated=ownerRefute(f.file,withdrawal);
 out=await read(f.db);assert.equal(out.state,'verified',reinstated);
 // supersession: a live check that supersedes the proof is the proof; the superseded row stops counting
 const g=fresh({draft:true});
 const first=legacy(g.file,{root:'root-a'});
 legacy(g.file,{root:'root-b',supersedes:first});
 assert.equal((await read(g.db)).state,'verified');
 // a verified contradiction (a page check that refutes) is a conflict, not a refusal and not a mint
 const c=fresh({draft:true});
 legacy(c.file,{polarity:'refutes',method:'page_check',route:'ratings_diary',root:'root-refute',scope:null});
 out=await read(c.db);assert.equal(out.state,'conflict');assert.equal(out.reason,'ledger_veto');
 // two Letterboxd ids with eligible proof for one TMDB id: conflict, nothing settled by guess
 const m=fresh({draft:true});
 legacy(m.file,{lid:'Ab1'});legacy(m.file,{lid:'Zz9'});
 out=await read(m.db);assert.equal(out.state,'conflict');assert.equal(out.reason,'multiple_lids');assert.deepEqual([...out.lids].sort(),['Ab1','Zz9']);
 // restricts alone (a title/year search) is never proof
 const r=fresh({draft:true});
 legacy(r.file,{polarity:'restricts',method:'title_year_search',route:'letterboxd_export_import',root:'root-search'});
 out=await read(r.db);assert.equal(out.state,'unknown');assert.equal(out.reason,'pair_not_proven');
 // a reconstructed row is history: not promoted (no live root), whatever its polarity
 const h=fresh({draft:true});
 legacy(h.file,{origin:'reconstruction',route:'unknown'});
 out=await read(h.db);assert.equal(out.state,'unknown');assert.equal(out.reason,'historical_not_promoted');
 assert.equal(await readClaimLedgerEligibleProof(h.db,{lid:'Ab1',tmdb:'603'}),false,'S2 parity: the same row is not an eligible proof there either');
}

// ---- DRAFT CONTRACT: persistence, replay, withdrawal, supersession, validity, disabled absence ------------------------------------------------------------------------------------------------------------
{
 const f=fresh({draft:true});
 const plan=await typed(f.db,f.file,base);
 const stored=rows(f.file,'SELECT * FROM film_identity_evidence');
 assert.equal(stored.length,1);assert.equal(stored[0].film_id,null,'no Film and no invented object');assert.equal(stored[0].object_kind,null);
 assert.equal(stored[0].evidence_key,plan.evidenceKey);assert.equal(stored[0].answer_class,'policy_video');assert.equal(stored[0].source_root,D);
 // an exact replay is a no-op (the key is the proposition)
 await typed(f.db,f.file,base,{requestId:'typed-2'});
 assert.equal(rows(f.file,'SELECT * FROM film_identity_evidence').length,1);
 // a refusal is typed evidence: state `refused`, never `verified`, never a mint, with validity computed from conditions
 let out=await read(f.db,{coverageVersion:'cov-1'});
 assert.equal(out.state,'refused');assert.equal(out.reason,'policy_video');assert.equal(out.authorizesAbsenceMint,false);
 assert.equal(out.refusal.answerClass,'policy_video');assert.equal(out.refusal.observedAt,base.observedAt);assert.equal(out.refusal.ruleVersion,'refusal-1');assert.equal(out.refusal.proofDigest,D);
 assert.equal(out.validity.status,'valid');
 assert.equal((await read(f.db)).state,'unknown','unknown coverage is not a valid refusal and not an absent one');assert.equal((await read(f.db)).reason,'unknown_coverage');
 // validity invalidation, one condition at a time
 for(const [conditions,reason] of [[{coverageVersion:'cov-2'},'coverage_changed'],[{coverageVersion:'cov-1',knownRules:['refusal-9']},'rule_changed'],[{coverageVersion:'cov-1',tmdbType:'tv'},'reclassified'],[{coverageVersion:'cov-1',ownerRequest:true},'owner_request']]){
  out=await read(f.db,conditions);assert.equal(out.state,'unknown',reason);assert.equal(out.reason,'refusal_invalidated');assert.ok(out.validity.reasons.includes(reason));
 }
 // a later verified relation wins and attaches to the same Film: the refusal is not shown as the answer
 const withProof=legacy(f.file);
 out=await read(f.db,{coverageVersion:'cov-1'});assert.equal(out.state,'verified');assert.equal(out.lid,'Ab1');
 // the owner's scoped withdrawal of the verified proof does not resurrect a refusal that is itself still in force
 ownerRefute(f.file,withProof);
 out=await read(f.db,{coverageVersion:'cov-1'});assert.equal(out.state,'refused');
}
{
 // withdrawal / reinstatement / supersession of the typed row, through the owner rows the ledger already defines
 const f=fresh({draft:true});
 const plan=await typed(f.db,f.file,base);
 const key=plan.evidenceKey;
 const sqlOwner=(target,label)=>{
  const evidenceKey=sha(label);
  sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,observed_at,origin,request_id,recorded_at) VALUES ("
   +[q(evidenceKey),'NULL',"'tmdb_movie'","'603'","'exists'",'NULL','NULL',"'refutes'","'owner_action'","'owner_statement'",q('owner-root'),q('letterboxd_resolution'),q(target),q(U),"'live'","'req-o'",q(U)].join(',')+');');
  return evidenceKey;
 };
 const withdrawn=sqlOwner(key,'w1');
 let out=await read(f.db,{coverageVersion:'cov-1'});
 assert.equal(out.state,'unknown');assert.equal(out.reason,'all_withdrawn','the owner withdrew the only refusal');
 sqlOwner(withdrawn,'w2');
 out=await read(f.db,{coverageVersion:'cov-1'});assert.equal(out.state,'refused','the withdrawal withdrawn reinstates the refusal');
 assert.equal(out.reason,'policy_video');
 // supersession: a new observation with a different class supersedes the earlier row of the same proposition, route and scope
 const g=fresh({draft:true});
 const first=await typed(g.db,g.file,base);
 await typed(g.db,g.file,{...base,answerClass:'policy_adult',answerDigest:sha('answer-3'),supersedesKey:first.evidenceKey},{requestId:'typed-4'});
 const sup=await read(g.db,{coverageVersion:'cov-1'});
 assert.equal(sup.state,'refused');assert.equal(sup.reason,'policy_adult','only the superseding row is in force');
 // a retained conflict class is state `conflict`, never a mint
 const c=fresh({draft:true});
 await typed(c.db,c.file,{...base,answerClass:'ambiguous_candidates'});
 const conflict=await read(c.db,{coverageVersion:'cov-1'});
 assert.equal(conflict.state,'conflict');assert.equal(conflict.reason,'ambiguous_candidates');assert.equal(conflict.authorizesAbsenceMint,false);
 // an absence assertion has no enabled rule: it never becomes proven_absent and never authorizes a mint
 const a=fresh({draft:true});
 await typed(a.db,a.file,{...base,polarity:'asserts'});
 const absence=await read(a.db,{coverageVersion:'cov-1'});
 assert.equal(absence.state,'unknown');assert.equal(absence.reason,'absence_rule_not_enabled');assert.equal(absence.authorizesAbsenceMint,false);
 assert.notEqual(absence.state,'proven_absent');
 // a stored row that breaks the model is `invalid` and fails closed
 const bad=fresh({draft:true});
 sqlite(bad.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,source_scope,observed_at,origin,request_id,recorded_at,answer_class,rule_version,coverage_version) VALUES ("
  +[q(sha('bad')),'NULL',"'tmdb_movie'","'603'","'exists'","'restricts'","'tmdb_first_admission'","'reverse_lookup'",q(D),q('letterboxd_resolution'),q(U),"'live'","'r'",q(U),q('timeout'),q('refusal-1'),q('cov-1')].join(',')+');');
 const invalid=await read(bad.db,{coverageVersion:'cov-1'});
 assert.equal(invalid.state,'invalid');assert.equal(invalid.reason,'answer_class');
}

// ---- read only, no side effects, and the failure path -----------------------------------------------------------------------------------------------------------------------------------------------------
{
 const f=fresh({draft:true});
 await typed(f.db,f.file,base);legacy(f.file,{lid:'Zz1',tmdb:'700'});
 const before=dump(f.file);
 const statements=[];
 const spy=d1Standin(f.file,{onQuery:text=>{statements.push(text);}});
 await read(spy,{coverageVersion:'cov-1'});await readTypedEvidence(spy,{sourceId:'700'});await readTypedEvidence(spy,{sourceId:'701'});
 assert.equal(dump(f.file),before,'a read writes nothing');
 assert.ok(statements.length>0&&statements.every(text=>/^\s*(WITH RECURSIVE|SELECT)/i.test(text)),'only SELECT statements ran: '+statements.find(text=>!/^\s*(WITH RECURSIVE|SELECT)/i.test(text)));
 assert.equal(statements.filter(text=>/https?:/i.test(text)).length,0);
 // a broken database answers `unavailable`, never an empty answer
 const broken={prepare(){throw new Error('D1_ERROR: boom');}};
 const out=await readTypedEvidence(broken,{sourceId:'603'});
 assert.equal(out.state,'unavailable');assert.equal(out.authorizesAbsenceMint,false);
 await assert.rejects(readTypedEvidence(f.db,{sourceId:'tmdb:603'}),error=>error.code==='typed_evidence_invalid');
 await assert.rejects(readTypedEvidence(f.db,{scheme:'letterboxd_lid',sourceId:'603'}),error=>error.code==='typed_evidence_invalid','LID-only is not a family of this slice');
}

console.log('Typed evidence family and reader (AIR-823 / ADR 0241 S3: verified on the real schema, refusal on the draft contract, fail-closed, dormant) passed.');
