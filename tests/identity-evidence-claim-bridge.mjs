// AIR-618 / ADR 0215 (Accepted), card E2b: the `claim_alias_bridge` evidence row helpers, on the sqlite3-CLI D1 stand-in. SYNTHETIC ids only. No Worker, R2, network or production access.
// ADR 0295 retired their only live producer (the ADR 0184 claim unit). The writer and its schema remain, so the helpers stay covered: the COMMIT-time writer state, the schema without control
// tables, the root and key rules, and that nothing in src/ calls them. The commit-time fence of the database is covered by tests/identity-evidence-commit-fence.mjs.
import {FACTS_SQL} from './personal-g1-numbered.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm} from '../src/canonical-mutations.js';
import {evidenceKeyOf} from '../src/identity-evidence.js';
import {bridgeEvidenceStatements,changeWriter,claimBridgeEvidence,planBridgeEvidence,readWriter} from '../src/identity-evidence-writer.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-claim-bridge-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const read=name=>fs.readFileSync('migrations/'+name,'utf8');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const WRITER_FILE='0042_identity_evidence_writer_control.sql';
assert.ok(chain.includes(WRITER_FILE));
// The full chain (schema 42 or later: the control tables exist) and the chain up to 0041 (the ledger without the control tables: the writer reads as `off`, ABSENT guard).
const full=path.join(root,'full.sqlite'),before=path.join(root,'before.sqlite');
assert.equal(sqlite(full,chain.map(read).join('\n')).status,0);
sqlite(full,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
assert.equal(sqlite(before,chain.slice(0,chain.indexOf(WRITER_FILE)).map(read).join('\n')).status,0);

const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-20T10:00:00.000Z',U='2026-11-01T00:00:00.000Z';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const FID=k=>'film:tmdb:'+k;
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const ROOT_A=sha('page-check-a'),ROOT_B=sha('page-check-b');
let n=0;
function database(template=full){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE+"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;").status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const seedFilm=(file,k)=>assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID(k)+"',2,'tmdb:"+k+"','Kept Title','"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(k)+"','tmdb','"+k+"',1,0,NULL);").status,0);
const ledger=file=>rows(file,'SELECT * FROM film_identity_evidence ORDER BY seq');
const claims=(file,k=1)=>rows(file,"SELECT value FROM film_external_id WHERE film_id='"+FID(k)+"' AND scheme='letterboxd' ORDER BY value").map(row=>row.value);
const seeded=(template=full)=>{const file=database(template);seedFilm(file,1);return file;};
const LID={contractVersion:2,externalIds:[{scheme:'letterboxd',value:'AAA1',trusted:true,conflicting:false,provenance:null}]};
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const ISO0=Date.parse('2026-11-25T09:00:00.000Z');
// The activation operator, as the owner-approved production operation would run it (here on the stand-in, never on production).
let tick=0;
const op=async(env,writer,kind,extra={})=>{
 const current=await readWriter(env,writer);
 return changeWriter(env,{writer,kind,expectedGeneration:current.generation,reason:'test '+kind,deployedVersion:'test-version',evidenceLink:'https://example.invalid/evidence',now:new Date(ISO0+(tick++)*1000).toISOString(),...extra});
};
const WRITER='claim_alias_bridge';
const setState=async(env,state)=>{
 if(state==='off')return;
 await op(env,WRITER,'activate');
 if(state==='on')await op(env,WRITER,'drain_complete',{drainEvidence:'synthetic drain evidence'});
};
const expectedRow=(film,lid,rootDigest)=>({subject_kind:'film',subject_value:film,relation:'film_has_id',object_kind:'letterboxd_lid',object_value:lid,polarity:'asserts',route:'ratings_alias_bridge',method:'alias_bridge',source_root:rootDigest,origin:'live',film_id:film,source_scope:null,source_order:null,scope_evidence_key:null,supersedes_key:null,reconstruction_run:null,reconstructed_from:null});
const keyOfRow=async(film,lid,rootDigest)=>evidenceKeyOf({subject:{kind:'film',value:film},relation:'film_has_id',object:{kind:'letterboxd_lid',value:lid},polarity:'asserts',route:'ratings_alias_bridge',method:'alias_bridge',sourceRoot:rootDigest,observedAt:T});

// ===== 6. the writer flip is decided at COMMIT time: statements prepared in one state commit under the state of the commit =====
{
 const plan=await planBridgeEvidence({filmId:FID(1),lid:'AAA1',root:ROOT_A,observedAt:T});
 for(const [prepared,commit,expectRow] of [['off','pending',true],['pending','off',false],['on','off',false],['off','off',false]]){
  const file=seeded(),env=envOf(file);
  await setState(env,prepared);
  const statements=await bridgeEvidenceStatements(env,plan,{requestId:'req-'+prepared+commit,at:T});
  assert.equal(statements.length,2,'an insert and an assertion');
  if(commit!==prepared){
   if(commit==='off')await op(env,WRITER,'deactivate');else await op(env,WRITER,'activate');
  }
  await mutateFilm(env,{id:FID(1),expectedRevision:0,at:T,requireExisting:true,film:LID,evidence:statements});
  assert.equal(ledger(file).length,expectRow?1:0,prepared+' -> '+commit+': the row exists exactly when the writer is pending or on at commit');
  assert.deepEqual(claims(file),['AAA1']);
 }
 // A matching duplicate passes the assertion (writer on); a mismatching one fails it (identity-evidence-writer tests).
 const file=seeded(),env=envOf(file);
 await setState(env,'on');
 const statements=await bridgeEvidenceStatements(env,plan,{requestId:'req-dup',at:T});
 await mutateFilm(env,{id:FID(1),expectedRevision:0,at:T,requireExisting:true,film:LID,evidence:statements});
 await mutateFilm(env,{id:FID(1),expectedRevision:1,at:T,requireExisting:true,film:{contractVersion:2,externalIds:[]},evidence:statements});
 assert.equal(ledger(file).length,1,'a valid duplicate adds nothing and does not fail the batch');
}

// ===== 7. a schema without the control tables (before 0042): ONE commit-time guard, never nothing =====
{
 const file=seeded(before),env=envOf(file);
 const hook=claimBridgeEvidence(env,{filmId:FID(1),lid:'AAA1',root:ROOT_A});
 const statements=await hook({requestId:'req-before',at:T});
 assert.equal(statements.length,1,'one guard statement, not an empty list');
 // A batch prepared before 0042 cannot commit after it was applied (that would be a silent gap inside a coverage interval); it fails and the caller replans.
 const raced=seeded(before),racedEnv=envOf(raced);
 const prepared=await claimBridgeEvidence(racedEnv,{filmId:FID(1),lid:'AAA1',root:ROOT_A})({requestId:'req-raced',at:T});
 assert.equal(sqlite(raced,read(WRITER_FILE)).status,0);
 await assert.rejects(()=>mutateFilm(racedEnv,{id:FID(1),expectedRevision:0,at:T,requireExisting:true,film:LID,evidence:prepared}),code('film_person_precondition'));
 assert.deepEqual(claims(raced),[],'the write did not commit without its evidence row after the apply');
 // A replan after the apply reads the schema again and now gets the insert and the assertion.
 const fresh=await claimBridgeEvidence(racedEnv,{filmId:FID(1),lid:'AAA1',root:ROOT_A})({requestId:'req-raced-2',at:T});
 assert.equal(fresh.length,2);
}

// ===== 9. the hand-over helpers: only a 64-hex root plans a row; the hook is absent for a rootless write =====
{
 assert.equal(claimBridgeEvidence({}, {filmId:FID(1),lid:'AAA1'}),undefined,'no root, no hook');
 assert.equal(claimBridgeEvidence({}, {filmId:FID(1),lid:'AAA1',root:null}),undefined);
 for(const bad of ['',ROOT_A.slice(2),ROOT_A.toUpperCase(),'z'.repeat(64),5,{}])await assert.rejects(()=>planBridgeEvidence({filmId:FID(1),lid:'AAA1',root:bad,observedAt:T}),code('identity_evidence_out_of_slice'));
 const plan=await planBridgeEvidence({filmId:FID(1),lid:'AAA1',root:ROOT_A,observedAt:T});
 assert.equal(plan.writer,'claim_alias_bridge');
 assert.equal(plan.evidenceKey,await keyOfRow(FID(1),'AAA1',ROOT_A));
 assert.equal(plan.evidenceKey,await planBridgeEvidence({filmId:FID(1),lid:'AAA1',root:ROOT_A,observedAt:'2030-01-01T00:00:00.000Z'}).then(other=>other.evidenceKey),'the observation time is not part of the key');
 assert.notEqual(plan.evidenceKey,(await planBridgeEvidence({filmId:FID(1),lid:'AAA1',root:ROOT_B,observedAt:T})).evidenceKey,'the root is part of the key');
 assert.notEqual(plan.evidenceKey,(await planBridgeEvidence({filmId:FID(1),lid:'AAA2',root:ROOT_A,observedAt:T})).evidenceKey);
 const env=envOf(seeded());
 await assert.rejects(()=>bridgeEvidenceStatements(env,{...plan,writer:'discovery_decision'},{requestId:'r',at:T}),code('identity_evidence_out_of_slice'));
 await assert.rejects(()=>bridgeEvidenceStatements(env,plan,{requestId:'bad id',at:T}),error=>error.code==='identity_evidence_writer_invalid'&&error.reason==='request_id');
 await assert.rejects(()=>bridgeEvidenceStatements(env,plan,{requestId:'r',at:'yesterday'}),error=>error.code==='identity_evidence_writer_invalid'&&error.reason==='at');
}

// ===== 12. wiring: no Worker code flips the writer, nothing reads the bridge rows, no caller of the bridge row is left =====
{
 const sources=fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js')).map(name=>path.join('src',String(name)));
 const writers=sources.filter(name=>/INSERT INTO identity_evidence_writer_change/.test(fs.readFileSync(name,'utf8')));
 assert.deepEqual(writers,['src/identity-evidence-writer.js'],'only the operator helper writes the transitions, and nothing in the Worker calls it');
 const readers=sources.filter(name=>/FROM film_identity_evidence/.test(fs.readFileSync(name,'utf8')));
 assert.deepEqual(readers,['src/claim-ledger-veto.js','src/film-aggregate-resolver.js','src/identity-evidence-family-a.js','src/identity-evidence-fence.js','src/identity-evidence-import.js','src/identity-evidence-refusal.js','src/identity-evidence-writer.js','src/identity-evidence.js','src/identity-work-archive-evidence-read.js'],'AIR-847 adds the typed Film resolver as a reader of the same_work rows (opt-in pairVeto, no caller enables it); the AIR-624 veto query and the inert AIR-623 inventory read are not imported by the Worker or the identity-work route; Diary and facts never read the ledger');
 for(const file of sources.filter(name=>name!=='src/identity-evidence-writer.js'))assert.ok(!/claimBridgeEvidence\(|planBridgeEvidence\(|bridgeEvidenceStatements\(/.test(fs.readFileSync(file,'utf8').replace(/\/\/.*$/gm,'')),file+' calls no bridge-row helper (ADR 0295 retired the claim unit)');
}

console.log('identity evidence claim bridge writer: ok');
