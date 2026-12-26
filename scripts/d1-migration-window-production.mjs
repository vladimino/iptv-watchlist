#!/usr/bin/env node
// Owner-only operator of the single D1 migration window v38 -> v47 (checkpoint A) -> v54 (checkpoint B), AIR-603. DORMANT: merging it authorizes nothing.
// One documented operator for one ordered, pinned manifest of 16 unchanged files (0039..0054). `--apply` is the only production write a SEPARATE owner L3 GO may approve; it is
// schema-only: no row of its own, no marker, authority, lease, flag, Task, Workflow, backfill, import or activation. Modeled on the verified 0038 operator
// (scripts/producer-outcome-0038-production.mjs): pinned target, pinned bytes, zero retries, one atomic batch per file, readback, no blind re-run. Its limits are NOT copied.
//
//   --status   (default) strictly read-only. Digest of the manifest and of this operator, the pinned target identity, the actual version, the verified contiguous prefix, the
//              plan (the files still to apply to checkpoint A and B), the quiet-window facts, the step-specific guards, the decision per target. Counts and codes only.
//   --apply    --target iptv --through 47|54 --start <actual version> --confirm apply --manifest-sha256 <64 hex> --operator-sha256 <64 hex>
//              For each remaining file, in order: re-read the whole state, require every precondition, send ONE atomic D1 batch of the statements extracted from the unchanged
//              file, read back the version, the objects of the whole chain (stored CREATE text) and the unchanged invariants. Stops at the target, at the first refusal, and at any
//              unknown outcome. Never retried, never split, never one transaction of several files, never parallel.
//
// Atomicity is NOT assumed of the transport. Every file starts with a guard statement that aborts it before anything changes unless the exact predecessor is present, and ends with
// the version update; a partial outcome is therefore always visible as a version that did not move together with objects that exist (`partial_schema`), and a partial or unknown
// outcome stops the operator: there is no blind resume, only a new `--status` and an owner decision. There is no rollback: schema_contract.version never goes down.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-adapter.mjs';
import {createPublishedBinding,STATEMENT_BYTES,migrationStatements,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {CHAIN_BOUNDARY_MARGIN_MS} from '../src/canonical-producer-fence.js';
import {CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=fileURLToPath(import.meta.url);
export const BASE_VERSION=38;
export const CHECKPOINT_A=47;
export const CHECKPOINT_B=54;
export const TARGETS=[CHECKPOINT_A,CHECKPOINT_B];
const step=(version,name,blob,sha256,scope)=>({version,from:version-1,to:version,file:'migrations/'+String(version).padStart(4,'0')+'_'+name+'.sql',blob,sha256,scope});
// The approved manifest candidate: Git blobs from the AIR-603 card (main bd621cc29d020e7ef9ec8d75b396a2a36cd210b7), SHA-256 computed from those exact bytes. The operator
// refuses any file whose bytes differ from BOTH pins. It is the baseline for the review; the GO names the digest the status prints, which the executor re-verifies first.
export const MANIFEST=[
 step(39,'receipt_operation_key','976a35b9ff936344bc1cd032f18e3cd9bddb51a7','eea8b97e3479061d25f84e896ec6bc7115bb6b36280c2b87614e3f19590af5a3','AIR-603 R1'),
 step(40,'tmdb_retirement_decision_movie_index','9dfaa6886a6b518c5acc45550fb3c162a703737a','35b9266b530143a9c3a7d3831e7e1320903952d66ff22e98a43d5c321787b098','AIR-603 / AIR-667'),
 step(41,'film_identity_evidence','6fb13f8c081c907f31a8f56d3d7ff3285a8c4def','ae0b6459d20ebfb773c715a93cad60abef82bd8de6aa25284ee6e393592e4d25','AIR-603 E1'),
 step(42,'identity_evidence_writer_control','8cc69ce68ea8a0241f274c6001d90a43553f00df','17a5b0c9e393de9af676d63860254d7dff5c8e36040095cd2538bed5f8382b29','AIR-638 ECM'),
 step(43,'film_redirect_by_target','82531769f25cc90441ea6e2b9e0189f9a7f8755e','b44fce5e0258816b1a75a3ddb7383cef5512a744313e8ecb5bcbebbc5c1a634f','AIR-648 schema substep'),
 step(44,'identity_evidence_reconstruction_import','49e3390e4bbf18b213a629eb30fbe09c1b9e3f05','671d5cc4898b0a938fdfd1da50d731037c046e63aa166369e23b38f5cc39492e','AIR-640 ERM'),
 step(45,'upstream_cooldown','c232acbef86e5edcf37dd972878f181376edef02','2d031f02d35a56d298ee7db89dd2a9fac611decae027fd0fee657cdab2a8b44d','AIR-606 UC1'),
 step(46,'letterboxd_admission_authority','7e39e3abb0b2ceb03e702f374982e7842e3f6968','21b8ca405ecf3fdd930c5e116075382b2837b6c628ff980014b6edf4a284668d','AIR-603 A1'),
 step(47,'catalog_enrichment','3c570fad8745bf1028425b47370aa96cf43869e2','7f3f18e31538d889f6377e31246907e0b5648a6643bd08fdd2230a2075db5715','AIR-606 C1'),
 step(48,'film_lid_admission','2a3af828fdbd188b10a2bbbe062f016736e48e53','c25243bdb516ad758b7f854f8af323ab7c3b71339632cdf1a5ed9bec6966e92c','AIR-676'),
 step(49,'film_metadata_provenance','c46cd8d1c3d3ad18623950b50182053bd2c47e64','253ebddb266d049a00df62f7b70c92ae206d3b57868d01839cd16a10be4684cd','AIR-632 part 1'),
 step(50,'discovery_enrichment_scope','056e8b600ce034f58547b6e8a95add36577b3762','b462a85b3b0848ece82dc7e80c2ec6150c17b11cf962f9a15fb7d85e7aa68902','AIR-685 schema substep'),
 step(51,'lid_recheck_intent','85c8efc9c8c679204cfd067b1386730541933793','882faa700ca1eb2e3a4a82f8add0a7da1fc2029c8499b062531517b22d52eb6d','AIR-677 part 1'),
 step(52,'lid_tmdb_attach_writer','9119adb9a29ad23912296822ff969f9217235c8a','7acd0ef636c3b0fa5ef87d3bad20b9bfca583115043a9567d17159ec2dd2d81f','AIR-677 part 2'),
 step(53,'provenance_other_language','551bb8649a6d1960cc9fd52ef9ab0f85150fa2db','088c6a9f58dddb61caf6b7c7071e2ef11515fc33fb7d28f6813e0e7f0b51f52c','AIR-632 part 2'),
 step(54,'retire_legacy_identity_assertion_tables','15443386be326a8d5bbb7ba7e154bb87adc245c7','13aba4b93c73a36fd52b2f2a98acb02955deb9fe00dbb27f178c5bde97fde150','AIR-625'),
];
// The tables 0054 may drop, and the objects that must not exist for them (the same condition the file's own guard enforces).
export const RETIRED_TABLES=['identity_assertion','identity_rule_version','identity_application'];
// The hourly cron fires at :08 UTC (AIR-993; :00 before) (Producer reconcile, schema probes). No statement is sent within TICK_GUARD_MINUTES of it. A margin around a documented tick, not a quota.
export const TICK_GUARD_MINUTES=5;
export const HOURLY_TICK_MINUTE=8;
// The quiet-window observation is valid only briefly: the apply re-reads the real clock before every file and refuses when the reads took longer.
export const PREFLIGHT_MAX_MS=60000;
const OPTIONS={'--target':'target','--confirm':'confirm','--through':'through','--start':'start','--manifest-sha256':'manifestSha256','--operator-sha256':'operatorSha256','--window':'window','--quiet-until':'quietUntil','--flag-off-until':'flagOffUntil','--serving-until':'servingUntil'};
const sha256=value=>createHash('sha256').update(value).digest('hex');
const gitBlob=bytes=>createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');
// Comments are dropped from both sides: the operator sends the extracted statements (no comments), a database built from the raw file keeps them.
const squash=text=>String(text||'').replace(/--[^\n]*/g,'').replace(/\/\*[\s\S]*?\*\//g,'').replace(/\s+/g,' ').replace(/ IF NOT EXISTS/i,'').trim();
const num=value=>value===null||value===undefined?null:Number(value);

export const fileBytes=(item,root=ROOT)=>fs.readFileSync(path.join(root,item.file));
export const filePinned=(item,bytes)=>sha256(bytes)===item.sha256&&gitBlob(bytes)===item.blob;
// The digest the GO names covers the ordered files AND the pinned reference schema.
export const manifestText=(root=ROOT)=>MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nreference '+referenceSha256(root)+'\n';
export const manifestSha256=(root=ROOT)=>sha256(manifestText(root));
export const operatorSha256=()=>sha256(fs.readFileSync(OPERATOR_PATH));
export const stepOf=version=>MANIFEST.find(item=>item.version===version)||null;

// The statements of one unchanged file, checked for their shape and position: guard first, version update last, nothing a schema-only file may not contain.
export function stepStatements(item,bytes=fileBytes(item),allowed=[]){
 if(!filePinned(item,bytes))throw new OperatorStop('file_not_pinned',3,{file:item.file});
 const statements=migrationStatements(bytes.toString('utf8'));
 const first=statements[0]||'',last=statements[statements.length-1]||'';
 const shaped=statements.length>=3
  &&/^INSERT INTO schema_contract \(id, version, note\)\s+SELECT [01], 0, 'refused'\s+WHERE NOT\b/i.test(first)
  &&new RegExp('^UPDATE schema_contract\\s+SET version = '+item.to+'\\b[\\s\\S]*\\bWHERE id = 1 AND version = '+item.from+'$','i').test(last)
  &&statements.slice(1,-1).every(sql=>/^(CREATE|DROP|ALTER|INSERT)\b/i.test(sql)||allowed.some(pattern=>pattern.test(sql)))
  &&!statements.some(sql=>!/^CREATE TRIGGER\b/i.test(sql)&&/\b(COMMIT|ROLLBACK|ATTACH|DETACH|VACUUM|PRAGMA|SAVEPOINT|RELEASE|BEGIN)\b/i.test(sql.replace(/'(?:[^']|'')*'/g,"''")));
 if(!shaped)throw new OperatorStop('file_refused',3,{file:item.file});
 return statements;
}

// ---- the exact reference schema ----
// The expected schema of EVERY version 38..54 is a pinned reference (scripts/d1-migration-window-reference.json), generated from the unchanged migration files by
// scripts/d1-migration-window-reference.mjs on a scratch SQLite database (a test regenerates it and requires equality, so it cannot drift from the files). It holds the
// fingerprint (type, table, normalized CREATE text) of EVERY object, including the base v38 objects, the ALTERed tables, the renamed v53 tables and the IF NOT EXISTS
// definitions, so a status never certifies a predecessor by version and names alone. Its SHA-256 is part of the manifest digest the GO names.
export const REFERENCE_PATH=path.join(ROOT,'scripts/d1-migration-window-reference.json');
// Only harmless formatting is normalized, token by token: comments, whitespace, identifier quoting (SQLite quotes a renamed table), identifier letter case and `IF NOT EXISTS`
// (the operator sends extracted statements without comments; a database built from the raw file keeps them). String literals are kept VERBATIM, case and spacing included:
// `IN ('pending', ...)` and `IN ('PENDING', ...)`, or two GLOB patterns, are different constraints and must stay different.
export function normalizeSql(text){
 const source=String(text||'');
 const tokens=[];
 let index=0;
 while(index<source.length){
  const character=source[index],next=source[index+1];
  if(/\s/.test(character)){index++;continue;}
  if(character==='-'&&next==='-'){while(index<source.length&&source[index]!=='\n')index++;continue;}
  if(character==='/'&&next==='*'){const end=source.indexOf('*/',index+2);index=end<0?source.length:end+2;continue;}
  if(character==="'"){
   let end=index+1;
   while(end<source.length){if(source[end]==="'"){if(source[end+1]==="'"){end+=2;continue;}break;}end++;}
   tokens.push(source.slice(index,end+1));index=end+1;continue;
  }
  if(character==='"'||character==='`'){
   let end=index+1;
   while(end<source.length){if(source[end]===character){if(source[end+1]===character){end+=2;continue;}break;}end++;}
   tokens.push(source.slice(index+1,end).toLowerCase());index=end+1;continue;
  }
  if(/[A-Za-z0-9_$]/.test(character)){let end=index+1;while(end<source.length&&/[A-Za-z0-9_$]/.test(source[end]))end++;tokens.push(source.slice(index,end).toLowerCase());index=end;continue;}
  tokens.push(character);index++;
 }
 const kept=[];
 for(let i=0;i<tokens.length;i++){
  if(tokens[i]==='if'&&tokens[i+1]==='not'&&tokens[i+2]==='exists'){i+=2;continue;}
  kept.push(tokens[i]);
 }
 // a single space only where two word-like tokens meet; everything else joins without one
 const wordy=token=>/^[a-z0-9_$]/.test(token)&&token[0]!=="'";
 return kept.reduce((out,token,i)=>out+(i>0&&wordy(kept[i-1].slice(-1))&&wordy(token[0])?' ':'')+token,'');
}
export const objectFingerprint=row=>[row.type,row.tbl??row.tbl_name,sha256(normalizeSql(row.sql)).slice(0,16)];
// Names that SQLite or the platform own: never part of the comparison.
export const ownedName=name=>name.startsWith('sqlite_')||name.startsWith('_cf_');
export const referenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,'scripts/d1-migration-window-reference.json'));
export const referenceSha256=(root=ROOT)=>sha256(referenceBytes(root));
const referenceCache=new Map();
// -> {at:version -> Map(name -> [type,tbl,hash]), later:name -> Map(hash -> lowest version carrying it)}
export function loadReference(root=ROOT){
 const bytes=referenceBytes(root),key=sha256(bytes);
 if(referenceCache.has(key))return referenceCache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(BASE_VERSION,current);
 for(let version=BASE_VERSION+1;version<=CHECKPOINT_B;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[]),alternates:data.acceptedAlternates||{}};
 referenceCache.set(key,loaded);
 return loaded;
}

// ---- reads ----
// Every read must carry a result array: a missing or malformed answer is never read as "no rows" (an idle lease, an empty table). The reused adapter turns a missing
// result into []; the production binding of this operator uses allStrict, and this check covers any other binding.
const rowsOf=async(binding,sql)=>{
 const answer=await binding.prepare(sql).bind().all();
 if(!answer||!Array.isArray(answer.results))throw new OperatorStop('unknown_state',3,{reason:'malformed_read'});
 return answer.results;
};
// A COUNT or MAX read always answers exactly one row with numbers; anything else is unreadable, never zero.
const factOf=async(binding,sql,...keys)=>{
 const rows=await rowsOf(binding,sql);
 if(rows.length!==1||keys.some(key=>!Number.isFinite(Number(rows[0]?.[key]))||rows[0][key]===null))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return Object.fromEntries(keys.map(key=>[key,Number(rows[0][key])]));
};
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);
const sortedRows=rows=>[...rows].sort((a,b)=>stable(a)<stable(b)?-1:stable(a)>stable(b)?1:0);
// Tables whose rows an apply must leave exactly as they are: every authority marker and the identity evidence writer control and its history (0052 rebuilds them).
const isMarker=name=>name.endsWith('_authority');
const CONTROL_TABLES=['identity_evidence_writer','identity_evidence_writer_change','film_metadata_provenance_control','catalog_enrichment_control','catalog_enrichment_scope','watchlist_discovery_wake'];
// Row-bearing tables a rebuild must preserve whole (0049 -> 0053): compared by count and a digest of their ordered rows.
const PRESERVED_TABLES=['film_metadata_field','film_metadata_history','film_metadata_owner_command','film_metadata_owner_release'];
// The large catalog tables are never read whole: a count and the highest rowid prove that no row came or went (a rebuild or a trigger of these files touches none of them).
const COUNTED_TABLES=['film','film_metadata','film_external_id','canonical_write_receipt','film_identity_evidence'];
// The quiet-window facts the window needs, and the version from which each table exists. A required fact that cannot be read is `state_unreadable`, never idle.
export const REQUIRED_QUIET=[['producerLiveLeases','canonical_producer_chain',23],['predictionLease','prediction_lease',7],['discoveryLease','discovery_lease',11],['discoveryTransferLoading','discovery_transfer',11],['importRunsOpen','identity_evidence_import_run',44]];

export async function readState(binding,{clock=Date.now,root=ROOT}={}){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  const state={contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
  for(const name of tables){
   if(isMarker(name))state.markers[name]=sortedRows(await rowsOf(binding,'SELECT * FROM '+name));
   else if(CONTROL_TABLES.includes(name))state.control[name]=sortedRows(await rowsOf(binding,'SELECT * FROM '+name));
  }
  for(const name of PRESERVED_TABLES)if(tables.has(name)){
   const rows=sortedRows(await rowsOf(binding,'SELECT * FROM '+name));
   state.preserved[name]={rows:rows.length,digest:sha256(stable(rows))};
  }
  for(const name of COUNTED_TABLES)if(tables.has(name)){
   const row=await factOf(binding,'SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS top FROM '+name,'n','top');
   state.preserved[name]={rows:row.n,top:row.top};
  }
  // Quiet-window facts that live in D1. The Workflow instances, the Scheduled Tasks and the EPG orchestration documents are NOT visible here: the status says so (`unobservable`).
  const quiet={};
  if(tables.has('canonical_producer_chain')){
   const chains=await rowsOf(binding,"SELECT owner_state AS state, lease_expires_at AS lease FROM canonical_producer_chain WHERE owner_state IN ('pending','active','released')");
   const nowMs=clock();
   quiet.producerLiveLeases=chains.filter(row=>row.state==='pending'||(row.state==='active'&&!(Date.parse(row.lease)+CHAIN_BOUNDARY_MARGIN_MS<nowMs))).length;
  }
  const nowMs=clock();
  if(tables.has('prediction_lease'))quiet.predictionLease=(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_lease WHERE expires_at > '+nowMs,'n')).n;
  if(tables.has('discovery_lease'))quiet.discoveryLease=(await factOf(binding,'SELECT COUNT(*) AS n FROM discovery_lease WHERE lease_id IS NOT NULL AND expires_at > '+nowMs,'n')).n;
  if(tables.has('discovery_transfer'))quiet.discoveryTransferLoading=(await factOf(binding,"SELECT COUNT(*) AS n FROM discovery_transfer WHERE state = 'loading'",'n')).n;
  if(tables.has('identity_evidence_import_run'))quiet.importRunsOpen=(await factOf(binding,"SELECT COUNT(*) AS n FROM identity_evidence_import_run WHERE state IN ('staging', 'running')",'n')).n;
  state.quiet=quiet;
  // 0054: the three tables must hold nothing and nothing may depend on them (the same condition the file's own guard checks).
  const retired={present:RETIRED_TABLES.filter(name=>tables.has(name)),rows:{}};
  for(const name of retired.present)retired.rows[name]=(await factOf(binding,'SELECT COUNT(*) AS n FROM '+name,'n')).n;
  const needles=RETIRED_TABLES.map(name=>name.toLowerCase());
  retired.dependents=master.filter(row=>!RETIRED_TABLES.includes(row.name)&&row.sql&&needles.some(needle=>row.sql.toLowerCase().includes(needle))).map(row=>row.type+':'+row.name).sort();
  retired.attached=master.filter(row=>RETIRED_TABLES.includes(row.tbl)&&row.type!=='table'&&row.sql).map(row=>row.type+':'+row.name).sort();
  state.retired=retired;
  state.chain=chainReport(state,{root});
  return state;
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}

// The actual schema against the pinned reference of the actual version: every object (base v38 ones included) present with the reference fingerprint, nothing else.
//  missing: in the reference, absent here.  changed: same name, another type or text.  extra: here, not in the reference.
//  early: a changed or extra object that equals what a LATER version creates (the next file was started, or a staging table is left): a partial schema, never a resume.
export function chainReport(state,{root=ROOT}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[]};
 if(version===null||version<BASE_VERSION||version>CHECKPOINT_B)return empty;
 const {at,transient:transientNames,alternates}=loadReference(root);
 const reference=at.get(version);
 const accepted=[];
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=CHECKPOINT_B;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 // a staging object a later file creates and removes again within itself (the pinned `transient` list) or a name a later version drops: its mere presence is a started file
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=CHECKPOINT_B;v++)if(at.get(v).has(name)&&!at.get(CHECKPOINT_B).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  // the single documented alternate: this object, this exact type and fingerprint, only inside its version range; every other difference stays `changed`
  else if(stable(found)!==stable(spec)&&alternates[name]&&alternates[name].type===found[0]&&alternates[name].hash===found[2]&&version>=alternates[name].fromVersion&&version<=alternates[name].toVersion&&found[0]===spec[0]&&found[1]===spec[1])accepted.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort()};
}

// ---- the dormant baseline: this window is schema-only ----
// Applying the files changes no behaviour only while the state they land on is the dormant one: Letterboxd admission at `r2` generation 0, no enrichment scope active or
// enabled and the control not active, provenance off, every identity evidence writer off. A different state is NOT silently treated as dormant: it needs an updated plan that
// names that baseline (for example a later B after A2 or C2 would), and the operator refuses until then.
export function dormantProblems(state){
 const problems=[];
 const admission=state.markers.letterboxd_admission_authority;
 if(admission){const row=admission[0];if(admission.length!==1||!row||row.mode!=='r2'||Number(row.generation)!==0)problems.push('letterboxd_admission_authority:not_r2_generation_0');}
 const scope=state.control.catalog_enrichment_scope;
 if(scope&&scope.some(row=>Number(row.activated)!==0||Number(row.enabled)!==0))problems.push('catalog_enrichment_scope:activated_or_enabled');
 const control=state.control.catalog_enrichment_control;
 if(control&&control.some(row=>row.state!=='inactive'||Number(row.generation)!==0))problems.push('catalog_enrichment_control:not_inactive_generation_0');
 const provenance=state.control.film_metadata_provenance_control;
 if(provenance&&(provenance.length!==1||provenance[0].mode!=='off'))problems.push('film_metadata_provenance_control:not_off');
 const writers=state.control.identity_evidence_writer;
 if(writers&&writers.some(row=>row.state!=='off'))problems.push('identity_evidence_writer:not_off');
 return problems;
}

// ---- decisions ----
// Inclusive on both sides: from :03:00.000 to :13:00.000 UTC the window is closed.
export const nearHourlyTick=nowMs=>{const date=new Date(nowMs);const intoHour=(date.getUTCMinutes()*60+date.getUTCSeconds())*1000+date.getUTCMilliseconds();const fromTick=(intoHour-HOURLY_TICK_MINUTE*60000+3600000)%3600000;return fromTick<=TICK_GUARD_MINUTES*60000||fromTick>=(60-TICK_GUARD_MINUTES)*60000;};
export function busyReason(state,item,{nowMs}){
 const q=state.quiet;
 if(!q)return 'state_unreadable';
 // fail closed: a fact the actual version requires that is missing or not a number is never idle
 const version=state.schemaVersion??0;
 for(const [key,,since] of REQUIRED_QUIET)if(version>=since&&!Number.isFinite(q[key]))return 'state_unreadable';
 if(q.producerLiveLeases>0)return 'producer_busy';
 if(q.predictionLease>0)return 'prediction_busy';
 if(q.discoveryLease>0)return 'discovery_busy';
 if(q.discoveryTransferLoading>0)return 'discovery_transfer_loading';
 if(q.importRunsOpen>0)return 'import_in_flight';
 if(nearHourlyTick(nowMs))return 'hourly_tick_window';
 return null;
}
// The step-specific refusals beyond the file's own guard. `defer` means: stop here WITHOUT undoing the verified predecessors (0054 with data or dependents).
export function stepGuard(state,item){
 if(item.version===50&&state.quiet?.discoveryTransferLoading!==0)return 'discovery_transfer_loading';
 if(item.version===54){
  const r=state.retired;
  if(!r||r.present.length!==RETIRED_TABLES.length)return 'defer_0054:tables_missing';
  if(RETIRED_TABLES.some(name=>r.rows[name]!==0))return 'defer_0054:tables_not_empty';
  if(r.dependents.length||r.attached.length)return 'defer_0054:dependents';
 }
 return null;
}
// What would happen next. `through` is the target (47 or 54); `start` is the version the caller pinned. Pure over the state.
export function decide(state,{through,start=null,nowMs=Date.now(),apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<BASE_VERSION||version>CHECKPOINT_B)return {decision:'schema_unexpected'};
 if(!state.chain.verified){
  // At v53 an extra object that names or is attached to a retired table is exactly what 0054 defers on (not a damaged predecessor): everything else must still match the reference.
  const known=new Set([...(state.retired?.dependents||[]),...(state.retired?.attached||[])]);
  const defers=version===53&&!state.chain.missing.length&&!state.chain.changed.length&&!state.chain.early.length&&state.chain.extra.length>0&&state.chain.extra.every(entry=>known.has(entry));
  if(!defers)return {decision:state.chain.early.length?'partial_schema':'predecessor_unverified'};
 }
 if(!TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=stepOf(version+1);
 const dormant=dormantProblems(state);
 if(dormant.length)return {decision:'baseline_not_dormant',detail:dormant.join(','),next:item.version};
 const guard=stepGuard(state,item);
 if(guard)return {decision:guard.startsWith('defer_0054')?'defer_0054':guard,detail:guard,next:item.version};
 const busy=busyReason(state,item,{nowMs});
 if(busy)return {decision:busy,next:item.version};
 return {decision:'apply',next:item.version};
}
const plan=(version,through)=>MANIFEST.filter(item=>item.from>=version&&item.to<=through).map(item=>item.version);

// The invariants one file must leave untouched, as a comparable value: every authority marker, every control row and the preserved tables; minus what that very file creates.
function invariants(state,item,root=ROOT){
 const {at}=loadReference(root);
 const created=new Set([...at.get(item.to).keys()].filter(name=>!at.get(item.from).has(name)));
 const pick=map=>Object.fromEntries(Object.entries(map).filter(([name])=>!created.has(name)));
 return stable({markers:pick(state.markers),control:pick(state.control),preserved:pick(state.preserved)});
}
// Expected new rows: 0046 inserts the Letterboxd marker as r2/0, 0049 the provenance control as off. Nothing else seeds a row.
export function seedProblems(state,item){
 const problems=[];
 if(item.version===46){const row=state.markers.letterboxd_admission_authority?.[0];if(!row||row.mode!=='r2'||Number(row.generation)!==0)problems.push('seed:letterboxd_admission_authority');}
 if(item.version>=49){const row=state.control.film_metadata_provenance_control?.[0];if(!row||row.mode!=='off')problems.push('seed:film_metadata_provenance_control');}
 return problems;
}

export const view=state=>state?({schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,chain:state.chain,quiet:state.quiet,dormantBaseline:{ok:dormantProblems(state).length===0,problems:dormantProblems(state)},
 retired54:state.retired?{present:state.retired.present.length,rows:state.retired.rows,dependents:state.retired.dependents,attached:state.retired.attached}:null,
 markers:Object.fromEntries(Object.entries(state.markers).map(([name,rows])=>[name,rows.map(row=>({mode:row.mode??null,cutover:row.cutover??null,generation:num(row.generation)}))])),controlRows:Object.fromEntries(Object.entries(state.control).map(([name,rows])=>[name,rows.length])),preserved:state.preserved}):null;

// One file, one batch. `ctx.submitted` names the file whose batch left this process, so every later exit can say which file the outcome belongs to.
async function write(binding,statements,ctx,before,item,{clock,root}){
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readState(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose read-back equals the before-state in the version, the chain and every invariant may end as "not applied". Everything else is unknown.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&invariants(after,item,root)===invariants(before,item,root);
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[...(ctx.applied||[])],state:view(after)});
 }
}

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=Date.now,root=ROOT,gates={}}={}){
 if(params.window==='v56')return executeV56(command,{binding,ctx,params,clock,root});
 if(params.window==='v67')return executeV67(command,{binding,ctx,params,clock,root});
 if(params.window==='v69')return executeV69(command,{binding,ctx,params,clock,root});
 if(params.window==='v70')return executeV70(command,{binding,ctx,params,clock,root});
 if(params.window==='v73')return executeV73(command,{binding,ctx,params,clock,root});
 if(params.window==='v74')return executeV74(command,{binding,ctx,params,clock,root});
 if(params.window==='v80')return executeV80(command,{binding,ctx,params,clock,root});
 if(params.window==='v81')return executeV81(command,{binding,ctx,params,clock,root});
 if(params.window==='v82')return executeV82(command,{binding,ctx,params,clock,root});
 if(params.window==='v83')return executeV83(command,{binding,ctx,params,clock,root});
 if(params.window==='v86')return executeV86(command,{binding,ctx,params,clock,root});
 if(params.window==='v87')return executeV87(command,{binding,ctx,params,clock,root});
 if(params.window==='v88')return executeV88(command,{binding,ctx,params,clock,root});
 if(params.window==='v104')return executeV104(command,{binding,ctx,params,clock,root});
 if(params.window==='v108')return executeV108(command,{binding,ctx,params,clock,root});
 if(params.window==='v107')return executeV107(command,{binding,ctx,params,clock,root});
 if(params.window==='v106')return executeV106(command,{binding,ctx,params,clock,root});
 if(params.window==='v105')return executeV105(command,{binding,ctx,params,clock,root});
 if(params.window==='v103')return executeV103(command,{binding,ctx,params,clock,root});
 if(params.window==='v102')return executeV102(command,{binding,ctx,params,clock,root});
 if(params.window==='v101')return executeV101(command,{binding,ctx,params,clock,root});
 if(params.window==='v100')return executeV100(command,{binding,ctx,params,clock,root});
 if(params.window==='v99')return executeV99(command,{binding,ctx,params,clock,root});
 if(params.window==='v98')return executeV98(command,{binding,ctx,params,clock,root});
 if(params.window==='v97')return executeV97(command,{binding,ctx,params,clock,root});
 if(params.window==='v96')return executeV96(command,{binding,ctx,params,clock,root});
 if(params.window==='v95')return executeV95(command,{binding,ctx,params,clock,root});
 if(params.window==='v94')return executeV94(command,{binding,ctx,params,clock,root});
 if(params.window==='v93')return executeV93(command,{binding,ctx,params,clock,root});
 if(params.window==='v92')return executeV92(command,{binding,ctx,params,clock,root});
 if(params.window==='v91')return executeV91(command,{binding,ctx,params,clock,root});
 if(params.window==='v90')return executeV90(command,{binding,ctx,params,clock,root});
 if(params.window==='v89')return executeV89(command,{binding,ctx,params,clock,root});
 if(params.window==='v79')return executeV79(command,{binding,ctx,params,clock,root});
 if(params.window==='v78')return executeV78(command,{binding,ctx,params,clock,root});
 if(params.window==='v77')return executeV77(command,{binding,ctx,params,clock,root});
 if(params.window==='v76')return executeV76(command,{binding,ctx,params,clock,root});
 if(params.window==='v75')return executeV75(command,{binding,ctx,params,clock,root});
 if(params.window==='v71')return executeV71(command,{binding,ctx,params,clock,root});
 if(params.window==='v68')return executeV68(command,{binding,ctx,params,clock,root});
 if(params.window==='v58')return executeV58(command,{binding,ctx,params,clock,root,gates});
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readState(binding,{clock,root});
 const digest=manifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>CHECKPOINT_B).sort();
  return {operation:'status',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:referenceSha256(root),filesPinned:pins,
   files:MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,checkpoint:item.to<=CHECKPOINT_A?'A':'B',scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...view(current),
   plan:Object.fromEntries(TARGETS.map(target=>[target,{remaining:current.schemaVersion===null?null:plan(current.schemaVersion,target),...decide(current,{through:target,nowMs:decidedMs})}])),
   unobservable:['Workflow instances','Scheduled Tasks','EPG orchestration documents','deployed Worker version','D1 account/UUID are checked by the transport, the deployed commit by the owner-approved preflight']};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 // The freshness of every quiet-window observation is measured from when that observation BEGAN, never from when the previous readback ended. The first file uses the
 // observation above; every later file gets its own fresh observation (the readback of the previous file is verification only, not a preflight).
 let observedMs=startedMs;
 for(;;){
  const verdict=decide(current,{through,start:done.length?current.schemaVersion:start,nowMs:clock(),apply:true});
  if(verdict.decision==='already_at_target'&&done.length)return {operation:'apply',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:view(current)};
  if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[...done],...(verdict.detail?{detail:verdict.detail}:{}),state:view(current)});
  const item=stepOf(verdict.next);
  const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
  // The write boundary: the real clock again, immediately before this file. A preflight that crossed into the tick guard, or whose observation began too long ago, refuses with nothing sent.
  const boundaryMs=clock();
  if(nearHourlyTick(boundaryMs))throw new OperatorStop('hourly_tick_window',3,{applied:[...done],at:new Date(boundaryMs).toISOString()});
  if(boundaryMs-observedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:boundaryMs-observedMs});
  await write(binding,statements,ctx,current,item,{clock,root});
  let after;
  try{after=await readState(binding,{clock,root});}
  catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[...done]});}
  const problems=[];
  if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
  if(!after.chain.verified)problems.push(...after.chain.missing.map(name=>'missing:'+name),...after.chain.changed.map(name=>'changed:'+name),...after.chain.extra.map(name=>'extra:'+name));
  if(invariants(after,item,root)!==invariants(current,item,root))problems.push('changed_invariant');
  problems.push(...seedProblems(after,item));
  if(item.version===54&&after.tables.some(name=>RETIRED_TABLES.includes(name)))problems.push('retired_table_present');
  if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[...done],state:view(after)});}
  ctx.track('committed');
  done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
  ctx.submitted=null;
  if(item.to>=through)return {operation:'apply',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:view(after)};
  // the next file's own fresh observation
  observedMs=clock();
  current=await readState(binding,{clock,root});
 }
}

export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg==='--status'||arg==='--apply');
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(commands.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.window!==undefined&&parsed.window!=='v108'&&parsed.window!=='v107'&&parsed.window!=='v106'&&parsed.window!=='v56'&&parsed.window!=='v58'&&parsed.window!=='v67'&&parsed.window!=='v68'&&parsed.window!=='v69'&&parsed.window!=='v70'&&parsed.window!=='v71'&&parsed.window!=='v73'&&parsed.window!=='v74'&&parsed.window!=='v75'&&parsed.window!=='v76'&&parsed.window!=='v77'&&parsed.window!=='v78'&&parsed.window!=='v79'&&parsed.window!=='v80'&&parsed.window!=='v81'&&parsed.window!=='v82'&&parsed.window!=='v83'&&parsed.window!=='v86'&&parsed.window!=='v87'&&parsed.window!=='v88'&&parsed.window!=='v89'&&parsed.window!=='v90'&&parsed.window!=='v91'&&parsed.window!=='v92'&&parsed.window!=='v93'&&parsed.window!=='v94'&&parsed.window!=='v95'&&parsed.window!=='v96'&&parsed.window!=='v97'&&parsed.window!=='v98'&&parsed.window!=='v99'&&parsed.window!=='v100'&&parsed.window!=='v101'&&parsed.window!=='v102'&&parsed.window!=='v103'&&parsed.window!=='v104'&&parsed.window!=='v105')throw new OperatorStop('usage',2);
 if(parsed.target===undefined){
  if(command!=='status'||parsed.window)throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const v108=parsed.window==='v108',v107=parsed.window==='v107',v106=parsed.window==='v106',v105=parsed.window==='v105',v104=parsed.window==='v104',v103=parsed.window==='v103',v102=parsed.window==='v102',v101=parsed.window==='v101',v100=parsed.window==='v100',v99=parsed.window==='v99',v98=parsed.window==='v98',v97=parsed.window==='v97',v96=parsed.window==='v96',v95=parsed.window==='v95',v94=parsed.window==='v94',v93=parsed.window==='v93',v56=parsed.window==='v56',v58=parsed.window==='v58',v67=parsed.window==='v67',v68=parsed.window==='v68',v69=parsed.window==='v69',v70=parsed.window==='v70',v71=parsed.window==='v71',v73=parsed.window==='v73',v74=parsed.window==='v74',v75=parsed.window==='v75',v76=parsed.window==='v76',v77=parsed.window==='v77',v78=parsed.window==='v78',v79=parsed.window==='v79',v80=parsed.window==='v80',v81=parsed.window==='v81',v82=parsed.window==='v82',v83=parsed.window==='v83',v86=parsed.window==='v86',v87=parsed.window==='v87',v88=parsed.window==='v88',v89=parsed.window==='v89',v90=parsed.window==='v90',v91=parsed.window==='v91',v92=parsed.window==='v92';
 if(command==='status'){if(Object.keys(parsed).some(key=>key!=='target'&&key!=='window'))throw new OperatorStop('usage',2);return {command,params:parsed.window?{window:parsed.window}:{}};}
 if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
 const through=Number(parsed.through),start=Number(parsed.start);
 const targets=v108?V108_TARGETS:v107?V107_TARGETS:v106?V106_TARGETS:v105?V105_TARGETS:v104?V104_TARGETS:v103?V103_TARGETS:v102?V102_TARGETS:v101?V101_TARGETS:v100?V100_TARGETS:v99?V99_TARGETS:v98?V98_TARGETS:v97?V97_TARGETS:v96?V96_TARGETS:v95?V95_TARGETS:v94?V94_TARGETS:v93?V93_TARGETS:v92?V92_TARGETS:v91?V91_TARGETS:v90?V90_TARGETS:v89?V89_TARGETS:v88?V88_TARGETS:v87?V87_TARGETS:v86?V86_TARGETS:v83?V83_TARGETS:v82?V82_TARGETS:v81?V81_TARGETS:v80?V80_TARGETS:v79?V79_TARGETS:v78?V78_TARGETS:v77?V77_TARGETS:v76?V76_TARGETS:v75?V75_TARGETS:v74?V74_TARGETS:v73?V73_TARGETS:v71?V71_TARGETS:v70?V70_TARGETS:v69?V69_TARGETS:v68?V68_TARGETS:v67?V67_TARGETS:v58?V58_TARGETS:v56?V56_TARGETS:TARGETS,base=v108?V108_BASE:v107?V107_BASE:v106?V106_BASE:v105?V105_BASE:v104?V104_BASE:v103?V103_BASE:v102?V102_BASE:v101?V101_BASE:v100?V100_BASE:v99?V99_BASE:v98?V98_BASE:v97?V97_BASE:v96?V96_BASE:v95?V95_BASE:v94?V94_BASE:v93?V93_BASE:v92?V92_BASE:v91?V91_BASE:v90?V90_BASE:v89?V89_BASE:v88?V88_BASE:v87?V87_BASE:v86?V86_BASE:v83?V83_BASE:v82?V82_BASE:v81?V81_BASE:v80?V80_BASE:v79?V79_BASE:v78?V78_BASE:v77?V77_BASE:v76?V76_BASE:v75?V75_BASE:v74?V74_BASE:v73?V73_BASE:v71?V71_BASE:v70?V70_BASE:v69?V69_BASE:v68?V68_BASE:v67?V67_BASE:v58?V58_BASE:v56?V56_BASE:BASE_VERSION,end=v108?V108_END:v107?V107_END:v106?V106_END:v105?V105_END:v104?V104_END:v103?V103_END:v102?V102_END:v101?V101_END:v100?V100_END:v99?V99_END:v98?V98_END:v97?V97_END:v96?V96_END:v95?V95_END:v94?V94_END:v93?V93_END:v92?V92_END:v91?V91_END:v90?V90_END:v89?V89_END:v88?V88_END:v87?V87_END:v86?V86_END:v83?V83_END:v82?V82_END:v81?V81_END:v80?V80_END:v79?V79_END:v78?V78_END:v77?V77_END:v76?V76_END:v75?V75_END:v74?V74_END:v73?V73_END:v71?V71_END:v70?V70_END:v69?V69_END:v68?V68_END:v67?V67_END:v58?V58_END:v56?V56_END:CHECKPOINT_B;
 if(!targets.includes(through)||!/^\d+$/.test(parsed.through))throw new OperatorStop('usage',2);
 // v56 only: the expiry of the external quiet proof the L3 plan supplies for exactly this invocation (UTC, `...Z`). Required there; the historical window does not take it.
 let quietUntilMs=null;
 if(v56||v58||v67||v68||v70){
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(parsed.quietUntil||''))throw new OperatorStop('usage',2);
  quietUntilMs=Date.parse(parsed.quietUntil);
  if(!Number.isFinite(quietUntilMs))throw new OperatorStop('usage',2);
 }else if(parsed.quietUntil!==undefined)throw new OperatorStop('usage',2);
 // v68 only: the expiry of the Controller's existing safe flag observation (effective AVAILABILITY_SOURCE_REFS=off on the serving Worker) for exactly this invocation. Required there; no other window takes it, and the operator itself cannot see the Worker environment.
 let flagOffUntilMs=null;
 if(v68){
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(parsed.flagOffUntil||''))throw new OperatorStop('usage',2);
  flagOffUntilMs=Date.parse(parsed.flagOffUntil);
  if(!Number.isFinite(flagOffUntilMs))throw new OperatorStop('usage',2);
 }else if(parsed.flagOffUntil!==undefined)throw new OperatorStop('usage',2);
 // v70 only: the expiry of the Controller's serving observation for exactly this invocation (ordinary deployment record: one compatible Worker version at 100%, and every nonterminal Catalog Enrichment Workflow instance on a compatible version_id). Required there; no other window takes it, and the operator itself cannot see the Worker fleet.
 let servingUntilMs=null;
 if(v70){
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(parsed.servingUntil||''))throw new OperatorStop('usage',2);
  servingUntilMs=Date.parse(parsed.servingUntil);
  if(!Number.isFinite(servingUntilMs))throw new OperatorStop('usage',2);
 }else if(parsed.servingUntil!==undefined)throw new OperatorStop('usage',2);
 if(!/^\d+$/.test(parsed.start||'')||start<base||start>=end)throw new OperatorStop('usage',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.manifestSha256||'')||!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 return {command,params:{through,start,manifestSha256:parsed.manifestSha256,operatorSha256:parsed.operatorSha256,...(v56||v58||v67||v68||v69||v70||v71||v73||v74||v75||v76||v77||v78||v79||v80||v81||v82||v83||v86||v87||v88||v89||v90||v91||v92||v93||v94||v95||v96||v97||v98||v99||v100||v101||v103||v102||v104||v105||v106||v107||v108?{window:v108?'v108':v107?'v107':v106?'v106':v105?'v105':v104?'v104':v103?'v103':v102?'v102':v101?'v101':v100?'v100':v99?'v99':v98?'v98':v97?'v97':v96?'v96':v95?'v95':v94?'v94':v93?'v93':v92?'v92':v91?'v91':v90?'v90':v89?'v89':v88?'v88':v87?'v87':v86?'v86':v83?'v83':v82?'v82':v81?'v81':v80?'v80':v79?'v79':v78?'v78':v77?'v77':v76?'v76':v75?'v75':v74?'v74':v73?'v73':v71?'v71':v70?'v70':v69?'v69':v68?'v68':v67?'v67':v58?'v58':'v56',...(v56||v58||v67||v68||v70?{quietUntilMs}:{}),...(v68?{flagOffUntilMs}:{}),...(v70?{servingUntilMs}:{})}:{})}};
}

// The production binding reads through allStrict: a response without a result array is an error, never an empty table. A statement without bound parameters is sent exactly as
// written (the shared binding would read a `?` inside a literal or a GLOB pattern of a migration file as a placeholder and refuse it): the window never binds a parameter.
const strictBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 if(params.length)throw new OperatorStop('usage',2,{reason:'window_binds_no_parameters'});
 const bytes=Buffer.byteLength(sql,'utf8');
 if(bytes>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);
 return {text:sql,async all(){return {results:await adapter.allStrict(sql,[])};},async first(){return (await adapter.allStrict(sql,[]))[0]??null;}};
}})});

export async function runD1MigrationWindowProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,clock=Date.now,root=ROOT}={}){
 // `ctx` outlives the try: whatever happened before a failure (the committed prefix, the file whose batch was sent, the recovery bookmark) is reported on EVERY exit.
 const ctx={writeState:'none',applied:[],submitted:null,bookmark:null,window:null,beforeImage:null,bookmarks:{},track(state){ctx.writeState=state;}};
 let binding=null,target=null,readBookmarkAfter=null;
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  if(deps){
   ({binding}=deps);
   if(parsed.command==='apply'&&deps.bookmark){ctx.bookmark=await deps.bookmark();readBookmarkAfter=deps.bookmark;ctx.readBookmark=deps.bookmark;}
  }else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=trackProductionWrites(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0}),{writeState:'none'});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   binding=strictBinding(createPublishedBinding(adapter),adapter);
   // A Time Travel bookmark is the recovery point recorded before the first high-impact schema change; no whole-database restore without a separate GO.
   if(parsed.command==='apply'){ctx.bookmark=await readBookmark(target,fetchImpl);readBookmarkAfter=()=>readBookmark(target,fetchImpl);ctx.readBookmark=readBookmarkAfter;}
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params,clock,root});
  let after=null;
  if(parsed.command==='apply'&&readBookmarkAfter)try{after=await readBookmarkAfter();}catch{after=null;}
  return {exit:0,result:{...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(Object.keys(ctx.bookmarks||{}).length?{bookmarks:ctx.bookmarks}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stop=normalize(error);
  const applied=ctx.applied||[];
  // A batch that committed and then failed its preservation check is committed and not accepted: `applied` stays empty (nothing was accepted) and the file outcome is `landed`.
  // Prefix commits and an unknown landing keep their existing meanings. A refusal before any commit stays `none`.
  const landedUnaccepted=ctx.writeState==='committed'&&stop.details?.fileOutcome==='landed';
  const writeState=ctx.writeState==='unknown'?'unknown':applied.length||landedUnaccepted?'committed':'none';
  const any=writeState!=='none';
  let postState,bookmarkAfter=null;
  if(any){
   try{postState=ctx.window==='v108'?(stop.details?.state||{readable:false}):ctx.window==='v107'?(stop.details?.state||{readable:false}):ctx.window==='v106'?(stop.details?.state||{readable:false}):ctx.window==='v105'?(stop.details?.state||{readable:false}):ctx.window==='v104'?(stop.details?.state||{readable:false}):ctx.window==='v103'?(stop.details?.state||{readable:false}):ctx.window==='v102'?(stop.details?.state||{readable:false}):ctx.window==='v101'?(stop.details?.state||{readable:false}):ctx.window==='v100'?(stop.details?.state||{readable:false}):ctx.window==='v99'?(stop.details?.state||{readable:false}):ctx.window==='v98'?(stop.details?.state||{readable:false}):ctx.window==='v97'?(stop.details?.state||{readable:false}):ctx.window==='v96'?(stop.details?.state||{readable:false}):ctx.window==='v95'?(stop.details?.state||{readable:false}):ctx.window==='v94'?(stop.details?.state||{readable:false}):ctx.window==='v93'?(stop.details?.state||{readable:false}):ctx.window==='v92'?(stop.details?.state||{readable:false}):ctx.window==='v91'?(stop.details?.state||{readable:false}):ctx.window==='v90'?(stop.details?.state||{readable:false}):ctx.window==='v89'?(stop.details?.state||{readable:false}):ctx.window==='v88'?(stop.details?.state||{readable:false}):ctx.window==='v87'?(stop.details?.state||{readable:false}):ctx.window==='v86'?(stop.details?.state||{readable:false}):ctx.window==='v83'?(stop.details?.state||{readable:false}):ctx.window==='v82'?(stop.details?.state||{readable:false}):ctx.window==='v81'?(stop.details?.state||{readable:false}):ctx.window==='v80'?(stop.details?.state||{readable:false}):ctx.window==='v79'?(stop.details?.state||{readable:false}):ctx.window==='v78'?v78View(await readV78(binding,{clock,root,ceiling:ctx.beforeImage?.maxRowid})):ctx.window==='v77'?v77View(await readV77(binding,{clock,root,ceiling:ctx.beforeImage?.maxRowid})):ctx.window==='v76'?v76View(await readV76(binding,{clock,root})):ctx.window==='v75'?v75View(await readV75(binding,{clock,root})):ctx.window==='v74'?v74View(await readV74(binding,{clock,root})):ctx.window==='v73'?v73View(await readV73(binding,{clock,root})):ctx.window==='v71'?v71View(await readV71(binding,{clock,root,sampleMaxRowid:ctx.beforeImage?.facts?.sampleMaxRowid})):ctx.window==='v70'?v70View(await readV70(binding,{clock,root})):ctx.window==='v69'?v69View(await readV69(binding,{clock,root})):ctx.window==='v68'?v68View(await readV68(binding,{clock,root})):ctx.window==='v67'?v67View(await readV67(binding,{clock,root})):ctx.window==='v58'?v58View(await readV58(binding,{clock,root})):ctx.window==='v56'?v56View(await readV56(binding,{clock,root})):view(await readState(binding,{clock,root}));}catch{postState={readable:false};}
   if(readBookmarkAfter)try{bookmarkAfter=await readBookmarkAfter();}catch{bookmarkAfter=null;}
  }
  const failedFileOutcome=stop.details?.fileOutcome==='landed'?'landed':ctx.writeState==='unknown'?'unknown':'not_applied';
  const details={...(stop.details||{})};delete details.applied;
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='none'?false:applied.length||landedUnaccepted?true:null,...(any?{retry:false,partial:applied.length>0&&stop.reason!=='usage',applied,
   ...(ctx.submitted?{failedFile:ctx.submitted,failedFileOutcome}:{}),
   ...(postState?{postState}:{}),...(ctx.beforeImage?{beforeImage:ctx.beforeImage}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(Object.keys(ctx.bookmarks||{}).length?{bookmarks:ctx.bookmarks}:{}),...(bookmarkAfter?{bookmarkAfter}:{})}:{}),
   ...(Object.keys(details).length?{details}:{})}};
 }
}
// ---- AIR-742 / AIR-770: one ordered window v56 -> v57 (A). The historical 38..54 manifest above is not rewritten. ----
// AIR-770: the Watchlist handoff/ack, repair-outcome and Catalog Enrichment episode files are held back (see migrations/README.md) and are not in this window: the active chain and this window end at 0057. The earlier 56 -> 61 and the provisional 56 -> 58 manifests are historical and not executable: their digests no longer match.
export const V56_BASE=56;
export const V56_END=57;
// Every confirmed version is a legal stop, so each file can be its own invocation with its own external quiet proof and expiry.
export const V56_TARGETS=[57];
export const V56_MANIFEST=[
 step(57,'event_publication','df19580b6c5e76c83ff1a14152b4d523f8ef5271','484a023622c3df4d00c81a35bee89b1271fb4dbf243d87280ee2e17ec8839f84','AIR-719'),
];
export const V56_REFERENCE_FILE='scripts/d1-migration-window-v56-reference.json';
// The one accepted alternate for 56-57 (owner decision 2 Dec 2026, AIR-719): this table, this type, this fingerprint, only inside this range. The loader refuses any other content.
export const V56_ALTERNATE={name:'canonical_producer_chain',type:'table',hash:'68a792a519e37cfe',canonicalHash:'068fdcaad8e8bc9d',fromVersion:56,toVersion:57};
const OUTCOME_COLUMNS='id, programme_run_id, input_generation, outcome, owner_epoch, at, run_recorded, pass_no, unit_count, n_applied, n_noop, n_kept, n_failed, open_at_completion, run_created_at, stopped_by, recovery_class, recovery, prior_state, handoff_count, takeover_count, relaunch_count, reopen_count, rebase_count, recovery_attempts, state, attempts, next_attempt_at, delivered_at, created_at';
const UNIT_COLUMNS='origin, run_key, pass_no, kind, unit_id, fingerprint, unit_digest, state, retry_owner, request_id, code, attempts, prereq_stamp, next_attempt_at, settled_by, created_at, updated_at, settled_at';
const EFFECT_COLUMNS='snapshot_id, effect, status, receipt, attempts, done_at';
const PROJECTION_COLUMNS='projection, lease_id, lease_until, started_at, finished_at, outcome, summary_json';
const TICK_COLUMNS='tick_id, started_at, finished_at, state, counts_json, delivered_at, delivery_attempts';
const CARRIERS=['letterboxd_slot','canonical_producer_outcome','catalog_enrichment_tick'];
export const v56ManifestText=(root=ROOT)=>V56_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv56-reference '+v56ReferenceSha256(root)+'\n';
export const v56ManifestSha256=(root=ROOT)=>sha256(v56ManifestText(root));
export const v56ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V56_REFERENCE_FILE));
export const v56ReferenceSha256=(root=ROOT)=>sha256(v56ReferenceBytes(root));
const v56Cache=new Map();
export function loadV56Reference(root=ROOT){
 const bytes=v56ReferenceBytes(root),key=sha256(bytes);
 if(v56Cache.has(key))return v56Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v56'||data.baseVersion!==V56_BASE)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared);
 const entry=declared[V56_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V56_ALTERNATE.type||entry.hash!==V56_ALTERNATE.hash||entry.canonicalHash!==V56_ALTERNATE.canonicalHash||entry.fromVersion!==V56_ALTERNATE.fromVersion||entry.toVersion!==V56_ALTERNATE.toVersion)throw new OperatorStop('reference_invalid',3);
 if(data.base[V56_ALTERNATE.name]?.[2]!==V56_ALTERNATE.canonicalHash)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V56_BASE,current);
 for(let version=V56_BASE+1;version<=V56_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v56Cache.set(key,loaded);
 return loaded;
}
export function chainReportV56(state,{root=ROOT}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[]};
 if(version===null||version<V56_BASE||version>V56_END)return empty;
 const {at,transient:transientNames}=loadV56Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V56_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V56_END;v++)if(at.get(v).has(name)&&!at.get(V56_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  // the single owner-accepted alternate: this object, same type and table, this exact fingerprint, only inside its version range; every other difference stays `changed`
  else if(stable(found)!==stable(spec)&&name===V56_ALTERNATE.name&&found[0]===V56_ALTERNATE.type&&spec[0]===V56_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V56_ALTERNATE.hash&&spec[2]===V56_ALTERNATE.canonicalHash&&version>=V56_ALTERNATE.fromVersion&&version<=V56_ALTERNATE.toVersion)accepted.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort()};
}
const columnCount=async(binding,table,column)=>{
 const info=await rowsOf(binding,"SELECT COUNT(*) AS n FROM pragma_table_info('"+table+"') WHERE name='"+column+"'");
 const value=info.length===1?info[0]?.n:null;
 if(info.length!==1||value===null||value===undefined||!Number.isInteger(Number(value))||Number(value)<0||String(value).trim()==='')throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return Number(value);
};
const digestOf=async(binding,sql)=>{
 const rows=sortedRows(await rowsOf(binding,sql));
 return sha256(stable(rows));
};
async function windowFacts(binding,state,{clock}){
 const tables=new Set(state.tables);
 const count=async name=>{
  if(!tables.has(name))return {present:false};
  const row=await factOf(binding,'SELECT COUNT(*) AS n FROM '+name,'n');
  return {present:true,n:row.n};
 };
 const nulls=async(table,column)=>{
  const exists=await columnCount(binding,table,column);
  if(!exists)return {present:false};
  if(!tables.has(table))return {present:false};
  const row=await factOf(binding,'SELECT COUNT(*) AS n FROM '+table+' WHERE '+column+' IS NOT NULL','n');
  return {present:true,n:row.n};
 };
 const facts={eventPublication:await count('event_publication'),pubMode:{},notes:await count('catalog_enrichment_episode_note'),reports:await count('catalog_enrichment_episode_report')};
 for(const name of CARRIERS)facts.pubMode[name]=await nulls(name,'pub_mode');
 facts.baselineSet=await nulls('projection_run','reporting_baseline_gen');
 facts.lastClosedSet=await nulls('projection_run','last_closed_gen');
 facts.attemptGenSet=await nulls('projection_run','attempt_gen');
 facts.boundaryThroughSet=await nulls('projection_run','boundary_through');
 facts.boundaryRevisionSet=await nulls('projection_run','boundary_revision');
 facts.emissionSet=await nulls('catalog_enrichment_tick','emission');
 facts.producerReleased=tables.has('canonical_producer_chain')?(await factOf(binding,"SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE owner_state='released'",'n')).n:null;
 const iso=new Date(clock()).toISOString();
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 facts.enrichmentLease=tables.has('projection_run')?(await factOf(binding,"SELECT COUNT(*) AS n FROM projection_run WHERE lease_id IS NOT NULL AND lease_until > '"+iso+"'",'n')).n:null;
 const digest=async(name,columns)=>tables.has(name)?digestOf(binding,'SELECT '+columns+' FROM '+name):null;
 facts.effectDigest=await digest('watchlist_effect',EFFECT_COLUMNS);
 facts.outcomeDigest=await digest('canonical_producer_outcome',OUTCOME_COLUMNS);
 facts.unitDigest=await digest('canonical_producer_unit_result',UNIT_COLUMNS);
 facts.projectionDigest=await digest('projection_run',PROJECTION_COLUMNS);
 facts.tickDigest=await digest('catalog_enrichment_tick',TICK_COLUMNS);
 return facts;
}
export function inertProblems(facts,version){
 const problems=[];
 if(!facts)return ['facts_unreadable'];
 if(version>=57){
  if(!facts.eventPublication?.present)problems.push('event_publication:absent');
  else if(facts.eventPublication.n!==0)problems.push('event_publication:not_empty');
  for(const name of CARRIERS){
   const column=facts.pubMode?.[name];
   if(!column?.present)problems.push(name+':pub_mode_absent');
   else if(column.n!==0)problems.push(name+':pub_mode_set');
  }
 }else if(facts.eventPublication?.present)problems.push('event_publication:present_early');
 // The episode carriers are on hold: none of their objects or columns may exist in this window.
 for(const [key,label] of [['baselineSet','episode_baseline'],['lastClosedSet','episode_last_closed'],['attemptGenSet','attempt_gen'],['boundaryThroughSet','boundary_through'],['boundaryRevisionSet','boundary_revision'],['emissionSet','tick_emission'],['notes','episode_note'],['reports','episode_report']])if(facts[key]?.present)problems.push(label+':present_early');
 return problems;
}
export function decideV56(state,{through,start=null,nowMs=Date.now(),apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V56_BASE||version>V56_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified){
  return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 }
 if(!V56_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V56_MANIFEST.find(entry=>entry.version===version+1);
 const inert=inertProblems(state.windowFacts,version);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 const busy=busyReason(state,item,{nowMs});
 if(busy)return {decision:busy,next:item.version};
 if(!Number.isFinite(state.windowFacts?.enrichmentLease))return {decision:'state_unreadable',next:item.version};
 if(state.windowFacts.enrichmentLease>0)return {decision:'enrichment_lease_held',next:item.version};
 if(!Number.isFinite(state.windowFacts?.producerReleased))return {decision:'state_unreadable',detail:'producer_released',next:item.version};
 // 0057 alters canonical_producer_outcome. A released chain can be claimed again. 
 if(state.windowFacts.producerReleased>0&&item.version===57)return {decision:'producer_released',next:item.version};
 if(!state.windowFacts.effectDigest||!state.windowFacts.outcomeDigest||!state.windowFacts.unitDigest)return {decision:'state_unreadable',detail:'before_image',next:item.version};
 return {decision:'apply',next:item.version};
}
const preservedProblems=(before,after,item)=>{
 const problems=[];
 if(stable(before.markers)!==stable(after.markers))problems.push('markers');
 if(stable(before.control)!==stable(after.control))problems.push('control');
 for(const key of ['effectDigest','outcomeDigest','unitDigest','projectionDigest','tickDigest'])if(before.windowFacts[key]!==after.windowFacts[key])problems.push(key);
 return problems;
};
async function readV56(binding,opts){
 const state=await readState(binding,opts);
 state.windowFacts=await windowFacts(binding,state,opts);
 state.chain=chainReportV56(state,opts);
 return state;
}
const imageOf=state=>({markersDigest:sha256(stable(state.markers||null)),controlDigest:sha256(stable(state.control||null)),effect:state.windowFacts?.effectDigest||null,outcome:state.windowFacts?.outcomeDigest||null,unit:state.windowFacts?.unitDigest||null,projection:state.windowFacts?.projectionDigest||null,tick:state.windowFacts?.tickDigest||null,producerReleased:state.windowFacts?.producerReleased??null,effectForeignKeys:state.windowFacts?.effectForeignKeys??null});
const v56View=state=>state?{...(({dormantBaseline,...rest})=>rest)(view(state)),window:'v56',baselineNote:'the 38-54 dormant baseline does not apply to this window; inert is the v56 verdict',producerReleased:state.windowFacts?.producerReleased??null,inert:{ok:inertProblems(state.windowFacts,state.schemaVersion).length===0,problems:inertProblems(state.windowFacts,state.schemaVersion)},beforeImage:imageOf(state)}:null;
async function executeV56(command,{binding,ctx,params,clock,root}){
 ctx.window='v56';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV56(binding,{clock,root});
 const digest=v56ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V56_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 const planOf=through=>V56_MANIFEST.filter(item=>item.from>=current.schemaVersion&&item.to<=through).map(item=>item.version);
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V56_END).sort();
  return {operation:'status',window:'v56',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v56ReferenceSha256(root),historicalManifestSha256:manifestSha256(root),filesPinned:pins,
   files:V56_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,checkpoint:'A',scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v56View(current),
   plan:Object.fromEntries(V56_TARGETS.map(target=>[target,{remaining:current.schemaVersion===null?null:planOf(target),...decideV56(current,{through:target,nowMs:decidedMs})}])),
   unobservable:['EVENTS_PUBLICATION and Discovery publication intervals (Worker bindings, not D1 rows)','Workflow instances, including one that has not taken a D1 lease yet','Scheduled Tasks','an in-flight Watchlist promotion that has not changed watchlist_effect yet','deployed Worker version','D1 account and UUID, checked by the transport'],
   externalValidity:'Each batch re-reads the D1 quiet facts immediately before it is sent: Producer chains (pending, live active, and released before 0057), prediction and Discovery leases, a loading transfer, the projector, import runs, the catalog-enrichment lease, and the affected-table digests. The two-minute Discovery reconcile, the Letterboxd Watchlist slots and a Catalog Enrichment drain are not paused. A lease or row they take before the boundary read stops the file. Work that starts after that read is outside what D1 can show; these are external facts: they are not proven by this operator or by the GO, and the L3 plan must supply a per-file live preflight with an expiry and a safe stop for each (runbook section External quiet facts). This operator does not add a pause.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 let observedMs=startedMs;
 for(;;){
  const verdict=decideV56(current,{through,start:done.length?current.schemaVersion:start,nowMs:clock(),apply:true});
  if(verdict.decision==='already_at_target'&&done.length)return {operation:'apply',window:'v56',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v56View(current)};
  if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[...done],...(verdict.detail?{detail:verdict.detail}:{}),state:v56View(current)});
  const item=V56_MANIFEST.find(entry=>entry.version===verdict.next);
  const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
  const boundaryMs=clock();
  if(nearHourlyTick(boundaryMs))throw new OperatorStop('hourly_tick_window',3,{applied:[...done],at:new Date(boundaryMs).toISOString()});
  if(boundaryMs-observedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:boundaryMs-observedMs});
  if(!Number.isFinite(params.quietUntilMs)||boundaryMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[...done],file:path.basename(item.file)});
  // The quiet facts are read again here, after the file bytes are pinned and immediately before the batch. A lease taken, released or renewed in between is a stop, not a send.
  // The observation that justifies the send is THIS read: its age and the tick distance are judged on a clock taken after the bookmark and after the read, never on the earlier one.
  const freshStartMs=clock();
  // A recovery bookmark before every final reread, so each file has its own point taken after the quiet proof was read and before the send .
  if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),['before'+item.version]:mark};}
  const fresh=await readV56(binding,{clock,root});
  const sendMs=clock();
  // The statements and `item` were chosen from the earlier read: the fresh read must still be at that predecessor and must still name the same next file.
  if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[...done],state:v56View(fresh),beforeImage:imageOf(current)});
  const again=decideV56(fresh,{through,start:item.from,nowMs:sendMs,apply:true});
  if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[...done],...(again.detail?{detail:again.detail}:{}),state:v56View(fresh),beforeImage:imageOf(current)});
  if(again.next!==item.version)throw new OperatorStop('intervening_write',3,{applied:[...done],reason_detail:'next_file_changed',state:v56View(fresh),beforeImage:imageOf(current)});
  if(nearHourlyTick(sendMs))throw new OperatorStop('hourly_tick_window',3,{applied:[...done],at:new Date(sendMs).toISOString()});
  if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:sendMs-freshStartMs});
  // The external quiet proof is judged at the same boundary, on the clock taken after the bookmark and the final read.
  if(sendMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[...done],file:path.basename(item.file)});
  if(preservedProblems(current,fresh,item).length)throw new OperatorStop('intervening_write',3,{applied:[...done],state:v56View(fresh),beforeImage:imageOf(current)});
  current=fresh;
  ctx.beforeImage=imageOf(current);
  ctx.submitted={version:item.version,file:path.basename(item.file)};
  ctx.track('unknown');
  try{await binding.batch(statements);}
  catch(error){
   if(error instanceof OperatorStop){ctx.track('none');throw error;}
   let after=null;try{after=await readV56(binding,{clock,root});}catch{after=null;}
   const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblems(current,after,item).length===0&&inertProblems(after.windowFacts,after.schemaVersion).length===0;
   ctx.track(clean?'none':'unknown');
   throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[...done],state:v56View(after),beforeImage:ctx.beforeImage||null});
  }
  let after;
  try{after=await readV56(binding,{clock,root});}
  catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[...done]});}
  const problems=[];
  if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
  if(!after.chain.verified)problems.push('chain');
  problems.push(...preservedProblems(current,after,item));
   problems.push(...inertProblems(after.windowFacts,after.schemaVersion).map(name=>'inert:'+name));
  if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[...done],state:v56View(after)});}
  ctx.track('committed');
  done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
  ctx.submitted=null;
  if(item.to>=through)return {operation:'apply',window:'v56',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v56View(after)};
  observedMs=clock();
  current=await readV56(binding,{clock,root});
 }
}

// ---- AIR-873: one ordered window v58 -> v67 (checkpoints A..E). The 38..54 and v56 manifests above are not rewritten. ----
// Step 1 (this section): the exact manifest of 0059..0067, its pinned reference and a strictly read-only `--status`. `--apply` of this window is refused (`window_apply_not_enabled`) until the per-file
// guards and the apply path of the next step exist; merging this section authorizes nothing. 0068 and later belong to the schema delivery gate of docs/process/agent-workflow.md, never to this manifest.
export const V58_BASE=58;
export const V58_END=67;
// Checkpoints (AIR-873): A 0059+0060 -> v60, B 0061+0062 -> v62, C 0063+0064 -> v64, D 0065+0066 -> v66, E 0067 -> v67. Every confirmed even version is a legal stop; the five checkpoints are not five required windows.
export const V58_CHECKPOINTS={A:60,B:62,C:64,D:66,E:67};
export const V58_TARGETS=Object.values(V58_CHECKPOINTS);
export const V58_REFERENCE_FILE='scripts/d1-migration-window-v58-reference.json';
export const V58_MANIFEST=[
 step(59,'event_record','d77e6d7d61fd3dc6fd07a046ee68eea770405ef6','496ac17003aa8668cf3c54978f485b36f5fe0bb8291bbb099793184cd2757da9','AIR-794 / AIR-776'),
 step(60,'film_search_index','bf54372e9f9bfc9182d0f0090b00828953e743c7','9e766e6e392a11ce685d9391453d96f9717e5a8337e19649b616ec8960a70d37','AIR-780'),
 step(61,'typed_refusal_ledger','7e84dcef16ad4f43b22242df7054fe852cd7cb2d','4c791c0f86518a0887e2f058d185d814bcd2a9517816ffe420f812237f645b77','AIR-830'),
 step(62,'event_authority','4ba9c8a2832e3c354bb57d4043dbc6c74bd9415f','863ba23964fe288f73ea8966c7e2d2d23f319c30ac8b8dc4f3409852fc2bbd2b','AIR-794 / AIR-796'),
 step(63,'receipt_effect_measurement','42245dd717eb39a8746bbaa583c437a6ffefc130','ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544','AIR-726 / AIR-725'),
 step(64,'film_predictions_relational','b66d2124735f7238f9f0883760f59b7ec14db9a8','13a57911be83460a8fe7ab4dd15672be4efa76094edcb58b6671d188b83782ad','AIR-832'),
 step(65,'person_enrichment','05fe49b24a58b6ac62aa387cfa80dfe4dbb8563a','a9ac9330e2985abb4a7d4af65b1dd912e8798f48a8f205f2094ec9d221124308','AIR-761 / AIR-756'),
 step(66,'catalog_enrichment_tick_pending_due','3fe26167de55046a53487d661b31af6db4655e2a','951432c46b2b89157fbd018eb3454b8e418649303e84092801998a3641e693c6','AIR-794 / AIR-737'),
 step(67,'producer_progress_identity_ledger','bd92b7d112e6be3e42f6770ca097ef1e3e1a3abc','504c9e292c45d8f4ae7ceae4ac8052aa775a5656901f49e153ff2f203993f22d','AIR-772 stage 2'),
];
// The only statements of the v58 window that are not CREATE/DROP/ALTER/INSERT, each pinned to its exact text and file: the sqlite_sequence bookkeeping of the 0061 rebuild and the
// intrinsic 0067 backfill (the only data change the AIR-873 GO covers). Anything else in any of the nine files is `file_refused`.
export const V58_EXTRA_STATEMENTS={
 61:[/^DELETE FROM sqlite_sequence WHERE name = 'film_identity_evidence_v61'$/],
 67:[/^UPDATE canonical_producer_chain\s+SET identity_restarts = recovery_attempts,\s+revision = revision \+ 1\s+WHERE recovery_attempts > 0$/],
};
export const v58StepStatements=(item,bytes=fileBytes(item))=>stepStatements(item,bytes,V58_EXTRA_STATEMENTS[item.version]||[]);
export const checkpointOf=version=>Object.entries(V58_CHECKPOINTS).find(([,to])=>version<=to)?.[0]||null;
export const v58ManifestText=(root=ROOT)=>V58_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv58-reference '+v58ReferenceSha256(root)+'\n';
export const v58ManifestSha256=(root=ROOT)=>sha256(v58ManifestText(root));
export const v58ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V58_REFERENCE_FILE));
export const v58ReferenceSha256=(root=ROOT)=>sha256(v58ReferenceBytes(root));
const v58Cache=new Map();
// The one PREPARED alternate (AIR-873 review, 6 Dec 2026): the AIR-603/AIR-719 one-token drift of `canonical_producer_chain`, as a pair of exact fingerprints derived from a fixture chain: `hash` for versions
// 58..66 and `derivedHash` for 67 (the same table after the four ALTERs of 0067). It is pinned here as well as in the reference, so a reference file cannot add another. It is NOT accepted by default:
// acceptance needs the explicit owner decision recorded in V58_ALTERNATE_DECISION (recorded below). No other difference is ever accepted, in either variant, and no normalization is applied.
export const V58_ALTERNATE={name:'canonical_producer_chain',type:'table',hash:'68a792a519e37cfe',derivedHash:'a26493a21c2a2b71',fromVersion:58,toVersion:67,derivedFromVersion:67};
// Owner decision A (6 Dec 2026, 21:29 Madrid): preserve exactly this known exception for v58-v67 without rebuilding the table. It accepts the two pinned fingerprints above and nothing else.
// It is not an authorization for a production write, a control change, the 0060 Search gate or an L3 apply.
export const V58_ALTERNATE_DECISION=Object.freeze({decision:'A',table:'canonical_producer_chain',date:'2026-12-06',record:'https://trello.com/c/ErCrobvC#comment-6b15c5bf402bea196424632f',approvalSource:'https://github.com/vladimino/iptv-watchlist/pull/1319#issuecomment-7464395558'});
export function loadV58Reference(root=ROOT){
 const bytes=v58ReferenceBytes(root),key=sha256(bytes);
 if(v58Cache.has(key))return v58Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v58'||data.baseVersion!==V58_BASE||data.endVersion!==V58_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||['type','hash','derivedHash','fromVersion','toVersion','derivedFromVersion'].some(field=>entry[field]!==V58_ALTERNATE[field]))throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V58_BASE,current);
 for(let version=V58_BASE+1;version<=V58_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v58Cache.set(key,loaded);
 return loaded;
}
// Same contract as chainReport/chainReportV56 over versions 58..67, with no alternate at all.
export function chainReportV58(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[]};
 if(version===null||version<V58_BASE||version>V58_END)return empty;
 const {at,transient:transientNames}=loadV58Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V58_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V58_END;v++)if(at.get(v).has(name)&&!at.get(V58_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 // the one prepared alternate: this table, this type, the exact fingerprint of the variant of THIS version (the derived one from 0067 on), and only with the recorded owner decision
 const alternateOf=(name,found,spec)=>name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===(version>=V58_ALTERNATE.derivedFromVersion?V58_ALTERNATE.derivedHash:V58_ALTERNATE.hash);
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&alternateOf(name,found,spec)){
   // the drift is known; without the owner decision it stays `changed` and the chain is not verified
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The Search compatibility gate for 0060 (AIR-808 / ADR 0243). 0060 turns the already deployed S3.2b/c maintenance paths of src/film-search-index-unit.js ON merely by creating both tables, and there is
// no maintenance flag. The gate is DELIVERED: PR #1321 (merge 990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e) put a static default-off dark compatibility gate in front of those paths (offline override stripped from the
// production bundle, real v59 -> 0060 -> v67 regression with an empty index), post-merge CI/CD 4/4 SUCCESS, Worker iptv version f08f8ca7-e14b-4e05-b876-9d7985281eac serving 100% (Controller acceptance in AIR-873,
// 7 Dec 2026). The identifier below is part of the operator digest the owner GO names; it is a pin of that delivery, not a GO. Only the offline tests can supply another value (including an absent gate) through the
// `gates` parameter of `execute`; the command line and the runtime cannot. With no gate every apply that would reach 0060 refuses (`search_compat_unconfirmed`) before any write.
export const V58_SEARCH_COMPAT_GATE='search-dark-0060:990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e';
// Tables the window itself creates are taken from the pinned reference, never from a hand-written list: every `table` object in v67 that v58 does not have must be empty after its file
// (event_authority is the one table a file seeds: the marker row r2/0 of 0062).
const createdTables=root=>{const {at}=loadV58Reference(root);return [...at.get(V58_END)].filter(([name,spec])=>spec[0]==='table'&&!at.get(V58_BASE).has(name)).map(([name])=>name).sort();};
const tablesCreatedBy=(version,root)=>{const {at}=loadV58Reference(root);return [...at.get(version)].filter(([name,spec])=>spec[0]==='table'&&!at.get(V58_BASE).has(name)).map(([name])=>name);};
const V58_SEEDED={event_authority:1};
// Aggregate witnesses of the large legacy tables (reading 20k rows through the HTTP API at every preflight is not sensible): a count plus sums over several columns. They detect a lost,
// added or altered row, not a swap that keeps every sum; the byte-level evidence is the offline proof of each file and the Time Travel bookmark taken before every file. Small tables use a full-row digest.
const AGG={
 film_identity_evidence:"COUNT(*) AS n, COALESCE(SUM(seq),0) AS a, COALESCE(SUM(COALESCE(length(evidence_key),-1)+COALESCE(length(CAST(source_ref AS TEXT)),-1)+COALESCE(length(CAST(object_value AS TEXT)),-1)),0) AS b, COALESCE(SUM(COALESCE(length(CAST(film_id AS TEXT)),-1)+COALESCE(length(CAST(observed_at AS TEXT)),-1)+COALESCE(length(CAST(recorded_at AS TEXT)),-1)+COALESCE(source_order,0)),0) AS c",
 canonical_write_receipt:"COUNT(*) AS n, COALESCE(SUM(COALESCE(applied_revision,-1)+COALESCE(planned_revision,-1)),0) AS a, COALESCE(SUM(attempts),0) AS b, COALESCE(SUM(length(request_id)+length(content_digest)),0) AS c, COALESCE(SUM(COALESCE(length(CAST(updated_at AS TEXT)),-1)),0) AS d",
 canonical_revision:"COUNT(*) AS n, COALESCE(SUM(revision),0) AS a, COALESCE(SUM(length(id)+length(kind)),0) AS b, COALESCE(SUM(COALESCE(length(CAST(updated_at AS TEXT)),-1)),0) AS c",
};
const DIGEST={
 enrichment_signal:'kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at',
 catalog_enrichment_scope:'scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at',
 catalog_enrichment_tick:'tick_id, started_at, finished_at, state, counts_json, delivered_at, delivery_attempts, pub_mode',
 film_metadata_provenance_control:'id, mode, revision, updated_at, updated_by',
 canonical_producer_chain:'programme_run_id, input_generation, run_key, release_pin, owner_epoch, owner_instance, claim_nonce, owner_state, lease_expires_at, handoff_count, takeover_count, rebase_count, relaunch_count, reopen_count, stopped_by, recovery_class, recovery_attempts, streak_started_at, next_attempt_at, progress_relaunches, revision, created_at, updated_at',
};
async function windowFactsV58(binding,state,root,{clock}){
 const tables=new Set(state.tables);
 const facts={counts:{},agg:{},digest:{}};
 for(const name of createdTables(root))facts.counts[name]=tables.has(name)?(await factOf(binding,'SELECT COUNT(*) AS n FROM '+name,'n')).n:null;
 for(const [name,columns] of Object.entries(AGG))if(tables.has(name))facts.agg[name]=await factOf(binding,'SELECT '+columns+' FROM '+name,...(columns.match(/ AS ([a-z]+)/g)||[]).map(entry=>entry.slice(4)));
 for(const [name,columns] of Object.entries(DIGEST))if(tables.has(name))facts.digest[name]=await digestOf(binding,'SELECT '+columns+' FROM '+name);
 // 0067 expects exactly this transformation of the chain rows: the intrinsic backfill raises `revision` by one on every row that has attempts. Nothing else on a row may move.
 if(tables.has('canonical_producer_chain')){
  const rows=await rowsOf(binding,'SELECT '+DIGEST.canonical_producer_chain+' FROM canonical_producer_chain');
  facts.producerExpectedAfter67=sha256(stable(sortedRows(rows.map(row=>Number(row.recovery_attempts)>0?{...row,revision:Number(row.revision)+1}:row))));
  facts.producerRows=rows.length;
  facts.producerWithAttempts=rows.filter(row=>Number(row.recovery_attempts)>0).length;
  facts.producerNonTerminal=(await factOf(binding,"SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE owner_state IN ('pending','active','released')",'n')).n;
 }
 if(tables.has('film_identity_evidence'))facts.evidenceSequence=(await rowsOf(binding,"SELECT seq FROM sqlite_sequence WHERE name = 'film_identity_evidence'")).map(row=>num(row.seq));
 // 0063 columns: every measurement column must be NULL after it (inert, gate off); read only once the column exists.
 facts.measure={};
 if(await columnCount(binding,'canonical_write_receipt','measure_state'))facts.measure.receiptsMeasured=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE measure_state IS NOT NULL OR measure_run_key IS NOT NULL OR measure_gen IS NOT NULL','n')).n;
 if(await columnCount(binding,'canonical_revision','last_request_id'))facts.measure.witnesses=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_revision WHERE last_request_id IS NOT NULL OR last_request_revision IS NOT NULL','n')).n;
 if(await columnCount(binding,'film_metadata_provenance_control','measure_gate'))facts.measure.gate=(await rowsOf(binding,'SELECT measure_gate AS gate, measure_gate_revision AS revision FROM film_metadata_provenance_control')).map(row=>[row.gate,num(row.revision)]);
 // 0067 columns: after it every row must carry identity_restarts = recovery_attempts and an empty baseline (stage 2 only seeds the ledger).
 facts.ledger={};
 if(await columnCount(binding,'canonical_producer_chain','identity_restarts')){
  facts.ledger.mismatch=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE identity_restarts <> recovery_attempts','n')).n;
  facts.ledger.baselineSet=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE progress_generation IS NOT NULL OR progress_pass IS NOT NULL OR progress_mark IS NOT NULL','n')).n;
 }
 // Catalog Enrichment and the shared projector: a held lease, a tick that is still running, or a Person scope row.
 const iso=new Date(clock()).toISOString();
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 facts.enrichmentLease=tables.has('projection_run')?(await factOf(binding,"SELECT COUNT(*) AS n FROM projection_run WHERE lease_id IS NOT NULL AND lease_until > '"+iso+"'",'n')).n:null;
 facts.ticksRunning=tables.has('catalog_enrichment_tick')?(await factOf(binding,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE state NOT IN ('finished','stopped')",'n')).n:null;
 facts.personScope=tables.has('catalog_enrichment_scope')?(await factOf(binding,"SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope = 'person'",'n')).n:null;
 // 0061: the commit witness is empty outside a transaction; a row means a writer is inside a fenced batch right now
 facts.identityWitness=tables.has('identity_evidence_commit_witness')?(await factOf(binding,'SELECT COUNT(*) AS n FROM identity_evidence_commit_witness','n')).n:null;
 facts.eventAuthority=tables.has('event_authority')?(await rowsOf(binding,'SELECT mode, generation FROM event_authority')).map(row=>[row.mode,num(row.generation)]):null;
 return facts;
}
async function readV58(binding,opts){
 const state=await readState(binding,opts);
 state.windowFacts=await windowFactsV58(binding,state,opts.root||ROOT,opts);
 state.chain=chainReportV58(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
// What every version of the window must show: a table a file created holds no row (event_authority exactly its r2/0 marker after 0062), no measurement column is set, the Person scope is absent.
export function inertProblemsV58(facts,version,root=ROOT){
 const problems=[];
 if(!facts)return ['facts_unreadable'];
 if(!Number.isInteger(version)||version<V58_BASE||version>V58_END)return ['version_outside_window'];
 for(const name of createdTables(root)){
  const count=facts.counts[name];
  const exists=tablesCreatedBy(version,root).includes(name);
  if(exists&&count!==(V58_SEEDED[name]??0))problems.push(name+':rows='+count);
  if(!exists&&count!==null&&count!==undefined)problems.push(name+':present_early');
 }
 if(version>=62&&stable(facts.eventAuthority)!==stable([['r2',0]]))problems.push('event_authority:not_r2_generation_0');
 if(version>=63){
  if(facts.measure?.receiptsMeasured!==0)problems.push('receipt_measurement:set_or_unreadable');
  if(facts.measure?.witnesses!==0)problems.push('revision_witness:set_or_unreadable');
  // the gate column defaults to `off` with revision 1 (0063): any other value means the gate was flipped, which no file of this window may do
  if(stable(facts.measure?.gate)!==stable([['off',1]]))problems.push('measure_gate:not_off_revision_1');
 }
 if(version>=65&&facts.personScope!==0)problems.push('person_scope:present');
 if(version>=67){
  if(facts.ledger?.mismatch!==0)problems.push('identity_ledger:not_equal_to_attempts');
  if(facts.ledger?.baselineSet!==0)problems.push('progress_baseline:set');
 }
 return problems;
}
export function decideV58(state,{through,start=null,nowMs=Date.now(),apply=false,root=ROOT,searchCompat=V58_SEARCH_COMPAT_GATE}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V58_BASE||version>V58_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V58_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V58_MANIFEST.find(entry=>entry.version===version+1);
 const facts=state.windowFacts;
 // refused BEFORE any write when the target passes 0060: a checkpoint is never left half-way at v59 by a gate that is already known to be missing
 if(item.version<=60&&through>=60&&!searchCompat)return {decision:'search_compat_unconfirmed',next:item.version};
 const inert=inertProblemsV58(facts,version,root);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 const busy=busyReason(state,item,{nowMs});
 if(busy)return {decision:busy,next:item.version};
 if(!Number.isFinite(facts?.enrichmentLease)||!Number.isFinite(facts?.ticksRunning))return {decision:'state_unreadable',next:item.version};
 if(facts.enrichmentLease>0)return {decision:'enrichment_lease_held',next:item.version};
 // 0061 rebuilds the evidence ledger and recreates the two 0056 fence triggers byte for byte. The writers are NOT required to be off (production has all three on, generation 2; the operator
 // never changes a control): what must hold is that no fenced batch is in flight, i.e. the commit witness is empty. 0065 and 0066 touch the Catalog Enrichment tables: no tick may still be running.
 if(item.version===61){
  if(state.tables.includes('identity_evidence_commit_witness')&&!Number.isFinite(facts.identityWitness))return {decision:'state_unreadable',detail:'identity_witness',next:item.version};
  if(facts.identityWitness>0)return {decision:'identity_witness_outstanding',next:item.version};
 }
 if((item.version===65||item.version===66)&&facts.ticksRunning>0)return {decision:'enrichment_tick_running',next:item.version};
 // 0067 alters the chain table and backfills rows: the strict drained interval, no chain that can still be claimed, released or renewed.
 if(item.version===67){
  if(!Number.isFinite(facts.producerNonTerminal))return {decision:'state_unreadable',detail:'producer_chains',next:item.version};
  if(facts.producerNonTerminal>0)return {decision:'producer_not_drained',next:item.version};
 }
 if(!facts.agg.film_identity_evidence||!facts.agg.canonical_write_receipt||!facts.agg.canonical_revision||!facts.digest.enrichment_signal||!facts.digest.catalog_enrichment_tick||!facts.digest.canonical_producer_chain)return {decision:'state_unreadable',detail:'before_image',next:item.version};
 return {decision:'apply',next:item.version};
}
// What one file must leave untouched or change exactly as specified. Everything else is `intervening_write`/`readback_mismatch`.
export function preservedProblemsV58(before,after,item,root=ROOT,{expectApplied=true}={}){
 const problems=[];
 const created=new Set(tablesCreatedBy(item.to,root));
 const pick=map=>Object.fromEntries(Object.entries(map).filter(([name])=>!created.has(name)&&name!=='film_metadata_provenance_control'));
 if(stable(pick(before.markers))!==stable(pick(after.markers)))problems.push('markers');
 if(stable(pick(before.control))!==stable(pick(after.control)))problems.push('control');
 if(stable(before.preserved)!==stable(after.preserved))problems.push('preserved_tables');
 for(const key of Object.keys(AGG))if(stable(before.windowFacts.agg[key])!==stable(after.windowFacts.agg[key]))problems.push('agg:'+key);
 for(const key of ['enrichment_signal','catalog_enrichment_scope','catalog_enrichment_tick','film_metadata_provenance_control'])if(before.windowFacts.digest[key]!==after.windowFacts.digest[key])problems.push('digest:'+key);
 if(stable(before.windowFacts.evidenceSequence)!==stable(after.windowFacts.evidenceSequence))problems.push('evidence_sequence');
 // the chain: unchanged by every file but 0067, which must produce exactly the expected backfill
 const chainBefore=before.windowFacts.digest.canonical_producer_chain,chainAfter=after.windowFacts.digest.canonical_producer_chain;
 // a REJECTED batch rolled back whole: the unchanged predecessor image is the expectation, never the backfill result
 if(item.version===67&&expectApplied){if(chainAfter!==before.windowFacts.producerExpectedAfter67)problems.push('digest:canonical_producer_chain_backfill');}
 else if(chainBefore!==chainAfter)problems.push('digest:canonical_producer_chain');
 return problems;
}
const imageOfV58=state=>({markersDigest:sha256(stable(state.markers||null)),controlDigest:sha256(stable(state.control||null)),preserved:state.preserved,agg:state.windowFacts?.agg,digest:state.windowFacts?.digest,producerExpectedAfter67:state.windowFacts?.producerExpectedAfter67,evidenceSequence:state.windowFacts?.evidenceSequence});
const v58View=state=>state?{...(({dormantBaseline,retired54,...rest})=>rest)(view(state)),window:'v58',baselineNote:'the 38-54 dormant baseline and the 0054 retirement facts do not apply to this window; inert is the v58 verdict',facts:state.windowFacts,inert:{ok:inertProblemsV58(state.windowFacts,state.schemaVersion).length===0,problems:inertProblemsV58(state.windowFacts,state.schemaVersion)},beforeImage:imageOfV58(state)}:null;
const V58_EXTERNAL='Each batch re-reads the D1 quiet facts immediately before it is sent. The two-minute Discovery reconcile, the Letterboxd slots, a Catalog Enrichment drain, the predictions runner and the EPG and Discovery Workflows are not paused by this operator; a lease or row they take before the boundary read stops the file. Work that starts after that read is outside what D1 can show: it is not proven by this operator or by the GO, and the L3 plan must supply a per-file live preflight with an expiry and a safe stop (runbook section External quiet facts). 0067 additionally requires the stage-2 Producer code to be the serving version.';
// Named Controller holdpoints that this operator cannot observe and therefore never asserts. They are printed by `status` and by every apply result: the operation is NOT accepted by D1 alone.
export const V58_HOLDPOINTS=[
 {checkpoint:'E',name:'serving_worker_probe',requirement:'the serving Worker reports the stage-2 Producer probe `ledgerSchema: new` after the readback of 0067, and the drained interval held from before the first read until the end of that readback',observedBy:'Controller, outside this operator'},
 {checkpoint:'all',name:'external_quiet_proof',requirement:'the per-file external quiet proof of the L3 plan was valid through the readback',observedBy:'Controller; the operator enforces only the expiry it was given'},
 {checkpoint:'A',name:'search_compat_gate',requirement:'compatible code that keeps the Film search index empty through v67 is deployed and old versions are excluded (AIR-808)',observedBy:'Search coordinator and Controller; the operator refuses while the constant is unset'},
];
// `gates` is a programmatic dependency of the tests only: the command line never sets it, so a GO cannot bypass the constant above.
async function executeV58(command,{binding,ctx,params,clock,root,gates={}}){
 ctx.window='v58';
 const searchCompat='searchCompat' in gates?gates.searchCompat:V58_SEARCH_COMPAT_GATE;
 const alternateDecision='alternateDecision' in gates?gates.alternateDecision:V58_ALTERNATE_DECISION;
 const opts={clock,root,alternateDecision};
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV58(binding,opts);
 const digest=v58ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V58_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 const planOf=through=>V58_MANIFEST.filter(item=>item.from>=current.schemaVersion&&item.to<=through).map(item=>item.version);
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V58_END).sort();
  return {operation:'status',window:'v58',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v58ReferenceSha256(root),filesPinned:pins,searchCompatGate:searchCompat,alternateDecision,controllerHoldpoints:V58_HOLDPOINTS,
   files:V58_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,checkpoint:checkpointOf(item.version),scope:item.scope})),
   checkpoints:V58_CHECKPOINTS,treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v58View(current),
   plan:Object.fromEntries(V58_TARGETS.map(target=>[target,{remaining:current.schemaVersion===null?null:planOf(target),...decideV58(current,{through:target,nowMs:decidedMs,root,searchCompat})}])),
   unobservable:['Workflow instances, including one that has not taken a D1 lease yet','Scheduled Tasks','EPG orchestration documents','an in-flight Watchlist promotion','deployed Worker version and which compatible code it carries','D1 account/UUID are checked by the transport'],
   externalValidity:V58_EXTERNAL};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 let observedMs=startedMs;
 for(;;){
  const verdict=decideV58(current,{through,start:done.length?current.schemaVersion:start,nowMs:clock(),apply:true,root,searchCompat});
  if(verdict.decision==='already_at_target'&&done.length)return {operation:'apply',window:'v58',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v58View(current),controllerHoldpoints:V58_HOLDPOINTS};
  if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[...done],...(verdict.detail?{detail:verdict.detail}:{}),state:v58View(current)});
  const item=V58_MANIFEST.find(entry=>entry.version===verdict.next);
  const statements=v58StepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
  const boundaryMs=clock();
  if(nearHourlyTick(boundaryMs))throw new OperatorStop('hourly_tick_window',3,{applied:[...done],at:new Date(boundaryMs).toISOString()});
  if(boundaryMs-observedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:boundaryMs-observedMs});
  if(!Number.isFinite(params.quietUntilMs)||boundaryMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[...done],file:path.basename(item.file)});
  const freshStartMs=clock();
  // A recovery bookmark before every final reread: each file has its own point, taken after the quiet proof was read and before the send.
  if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),['before'+item.version]:mark};}
  const fresh=await readV58(binding,opts);
  const sendMs=clock();
  if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[...done],state:v58View(fresh),beforeImage:imageOfV58(current)});
  const again=decideV58(fresh,{through,start:item.from,nowMs:sendMs,apply:true,root,searchCompat});
  if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[...done],...(again.detail?{detail:again.detail}:{}),state:v58View(fresh),beforeImage:imageOfV58(current)});
  if(again.next!==item.version)throw new OperatorStop('intervening_write',3,{applied:[...done],reason_detail:'next_file_changed',state:v58View(fresh),beforeImage:imageOfV58(current)});
  if(nearHourlyTick(sendMs))throw new OperatorStop('hourly_tick_window',3,{applied:[...done],at:new Date(sendMs).toISOString()});
  if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:sendMs-freshStartMs});
  if(sendMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[...done],file:path.basename(item.file)});
  // no write between the earlier read and this one: a changed legacy image is an intervening writer, not a state to build on
  if(stable(imageOfV58(current))!==stable(imageOfV58(fresh)))throw new OperatorStop('intervening_write',3,{applied:[...done],state:v58View(fresh),beforeImage:imageOfV58(current)});
  current=fresh;
  ctx.beforeImage=imageOfV58(current);
  ctx.submitted={version:item.version,file:path.basename(item.file)};
  ctx.track('unknown');
  try{await binding.batch(statements);}
  catch(error){
   if(error instanceof OperatorStop){ctx.track('none');throw error;}
   let after=null;try{after=await readV58(binding,opts);}catch{after=null;}
   // Only a PROVEN statement rejection whose read-back equals the before-state may end as "not applied"; the file's own guard and one atomic batch make that the only clean outcome.
   const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV58(current,after,item,root,{expectApplied:false}).length===0&&inertProblemsV58(after.windowFacts,after.schemaVersion,root).length===0;
   ctx.track(clean?'none':'unknown');
   throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[...done],state:v58View(after),beforeImage:ctx.beforeImage||null});
  }
  let after;
  try{after=await readV58(binding,opts);}
  catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[...done]});}
  const problems=[];
  if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
  if(!after.chain.verified)problems.push('chain');
  problems.push(...preservedProblemsV58(current,after,item,root));
  problems.push(...inertProblemsV58(after.windowFacts,after.schemaVersion,root).map(name=>'inert:'+name));
  if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[...done],state:v58View(after)});}
  ctx.track('committed');
  const acceptedMs=clock();
  done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(acceptedMs).toISOString()});
  ctx.submitted=null;
  // ACCEPTANCE. The file is committed and read back; whether the operation may be accepted as a whole is judged on the clock AFTER the readback. The external quiet proof is a promise
  // about an interval that ends only here: a readback that matches D1 after the proof expired is a committed file, not an accepted operation (no retry, no restore, no rollback).
  // Checkpoint E (0067) is the strict drained interval: the hourly tick guard and the drain facts must also hold at readback.
  if(acceptedMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired_at_readback',3,{file:item.file,fileOutcome:'committed',applied:[...done],state:v58View(after)});
  if(item.version===67){
   if(nearHourlyTick(acceptedMs))throw new OperatorStop('hourly_tick_at_readback',3,{file:item.file,fileOutcome:'committed',applied:[...done],state:v58View(after)});
   if(after.windowFacts.producerNonTerminal!==0)throw new OperatorStop('drain_violated_at_readback',3,{file:item.file,fileOutcome:'committed',applied:[...done],state:v58View(after)});
  }
  if(item.to>=through)return {operation:'apply',window:'v58',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v58View(after),controllerHoldpoints:V58_HOLDPOINTS};
  observedMs=clock();
  current=await readV58(binding,opts);
 }
}

// ---- AIR-863: one single-file window v67 -> v68 (0068, the inert Predictions migration-control schema S1 of AIR-862). The 38..54, v56 and v58 manifests above are not rewritten. ----
// DORMANT: merging this section authorizes nothing. `--apply` of this window is the S1_APPLY operation of ADR 0245 decision 16 and needs its own owner L3 GO naming the manifest digest, the operator digest and an
// expiry of the external quiet proof. The affected writers are the Predictions domain, aux and recovery writers, not the whole platform: the window therefore reads and requires only the Predictions facts below
// (no global quiet ritual, no hourly-tick guard, no Producer/Discovery/projector requirement). Everything else (one atomic batch, pinned bytes, bookmark, fresh reread, readback, stop on unknown) is the v56 pattern.
export const V67_BASE=67;
export const V67_END=68;
export const V67_TARGETS=[68];
export const V67_REFERENCE_FILE='scripts/d1-migration-window-v67-reference.json';
export const V67_MANIFEST=[
 step(68,'prediction_migration_control','d71dc0af5f06945419a0b076027dd210993ac14d','1c0a4254ebefa70221b5547e6d75f4192743684a8b2d4ec25c0a7491fedad80f','AIR-862 / AIR-863'),
];
export const v67ManifestText=(root=ROOT)=>V67_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv67-reference '+v67ReferenceSha256(root)+'\n';
export const v67ManifestSha256=(root=ROOT)=>sha256(v67ManifestText(root));
export const v67ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V67_REFERENCE_FILE));
export const v67ReferenceSha256=(root=ROOT)=>sha256(v67ReferenceBytes(root));
const v67Cache=new Map();
// The prior accepted AIR-873 v67 alternate, unchanged and not broadened: `canonical_producer_chain`, this type, this exact derived fingerprint (V58_ALTERNATE.derivedHash, the table after 0067), under the recorded
// V58_ALTERNATE_DECISION. 0068 does not touch the table, so the same fingerprint is the only accepted one before and after the file. No other object, hash or range is ever accepted.
export function loadV67Reference(root=ROOT){
 const bytes=v67ReferenceBytes(root),key=sha256(bytes);
 if(v67Cache.has(key))return v67Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v67'||data.baseVersion!==V67_BASE||data.endVersion!==V67_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V67_BASE||entry.toVersion!==V67_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V67_BASE,current);
 for(let version=V67_BASE+1;version<=V67_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v67Cache.set(key,loaded);
 return loaded;
}
export function chainReportV67(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V67_BASE||version>V67_END)return empty;
 const {at,transient:transientNames}=loadV67Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V67_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V67_END;v++)if(at.get(v).has(name)&&!at.get(V67_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The Predictions facts of the window. Counts, codes and digests only: no lease token, no queue text, no document body leaves this function. A lease is judged by its real expiry against the clock (a row that
// exists but has expired is not a writer), and every row is described by name, expiry and a bounded owner hint taken from its document (never the token), so a held lease is attributable.
const PREDICTION_PRESERVED={prediction_queue:'seq',prediction_pointer:'rowid',prediction_fingerprint:'rowid',prediction_lineage:'rowid',prediction_profile:'version',prediction_run:'rowid',prediction_event_outbox:'rowid',prediction_recovery_cohort:'rowid',prediction_recovery_intent:'rowid'};
const PREDICTION_ROW_TABLES=['prediction_domain_cas','prediction_aux_cas','prediction_recovery_revision'];
const ownerHint=text=>{try{const doc=JSON.parse(text);if(!doc||typeof doc!=='object')return null;for(const key of ['owner','instance','runner','run_id','runId','holder','task']){const value=doc[key];if(typeof value==='string'&&value.length)return key+':'+value.slice(0,48);}return Object.keys(doc).sort().slice(0,6).join(',');}catch{return null;}};
async function windowFactsV67(binding,state,{clock}){
 const tables=new Set(state.tables);
 const nowMs=clock();
 if(!Number.isFinite(nowMs))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 const facts={leases:null,leasesLive:null,intents:null,counts:{},rows:{},control:null,controlRows:null,journal:null,commits:null};
 if(tables.has('prediction_lease')){
  const leases=await rowsOf(binding,'SELECT name, expires_at, document_json FROM prediction_lease');
  facts.leases=sortedRows(leases.map(row=>({name:String(row.name),expiresAt:Number(row.expires_at),live:Number(row.expires_at)>nowMs,owner:ownerHint(row.document_json)})));
  facts.leasesLive=facts.leases.some(row=>!Number.isFinite(row.expiresAt))?null:facts.leases.filter(row=>row.live).length;
 }
 if(tables.has('prediction_domain_intent'))facts.intents=(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_domain_intent','n')).n;
 for(const [name,order] of Object.entries(PREDICTION_PRESERVED))if(tables.has(name)){
  const row=await factOf(binding,'SELECT COUNT(*) AS n, COALESCE(MAX('+order+'), 0) AS top FROM '+name,'n','top');
  facts.counts[name]={n:row.n,top:row.top};
 }
 for(const name of PREDICTION_ROW_TABLES)if(tables.has(name))facts.rows[name]=sha256(stable(sortedRows(await rowsOf(binding,'SELECT * FROM '+name))));
 if(tables.has('prediction_migration_control')){
  const rows=await rowsOf(binding,'SELECT * FROM prediction_migration_control');
  facts.controlRows=rows.length;
  facts.control=rows.length===1?Object.fromEntries(Object.entries(rows[0]).map(([key,value])=>[key,typeof value==='number'?value:value===null?null:String(value)])):null;
  // a stray or partial control object must reach the chain report as a stop, never a raw read error: the journal tables are read only when they exist
  if(tables.has('prediction_change_journal'))facts.journal=(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_change_journal','n')).n;
  if(tables.has('prediction_change_commit'))facts.commits=(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_change_commit','n')).n;
 }
 return facts;
}
// What the file must leave untouched in the window: both markers (every column, through the shared marker read), the CAS rows, the recovery revision and the row counts and high-water marks of the Predictions tables.
const preservedProblemsV67=(before,after)=>{
 const problems=[];
 if(stable(before.markers)!==stable(after.markers))problems.push('markers');
 for(const name of PREDICTION_ROW_TABLES)if(before.windowFacts.rows[name]!==after.windowFacts.rows[name])problems.push(name);
 if(stable(before.windowFacts.counts)!==stable(after.windowFacts.counts))problems.push('counts');
 return problems;
};
const markerRow=(state,name)=>state.markers?.[name]?.length===1?state.markers[name][0]:null;
// Inert: before the file the control objects are absent; after it the control row is exactly open / journal_active 0 / epoch 0 / no new commit / no baseline / no recorded modes, the journal and the commit table are empty, and neither marker is fenced.
export function inertProblemsV67(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 for(const name of ['prediction_domain_authority','prediction_aux_authority']){
  const row=markerRow(state,name);
  if(!row)problems.push(name+':not_single_row');
  else if(row.mode==='fenced')problems.push(name+':fenced');
 }
 if(version>=V67_END){
  const c=facts.control;
  if(facts.controlRows!==1||!c)problems.push('control:not_single_row');
  else{
   if(c.id!==1||c.state!=='open')problems.push('control:not_open');
   if(c.journal_active!==0)problems.push('control:journal_active');
   for(const key of ['activated_seq','main_gen0','aux_gen0','recovery_rev0','fence_epoch','new_commits'])if(c[key]!==0)problems.push('control:'+key);
   if(c.fenced_domain_mode!==null||c.fenced_aux_mode!==null)problems.push('control:fenced_modes_recorded');
  }
  if(facts.journal!==0)problems.push('journal:not_empty');
  if(facts.commits!==0)problems.push('commits:not_empty');
 }else if(facts.controlRows!==null||facts.journal!==null)problems.push('control:present_early');
 return problems;
}
export function decideV67(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V67_BASE||version>V67_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V67_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V67_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||facts.leasesLive===null||facts.leasesLive===undefined||!Number.isFinite(facts.intents))return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV67(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 if(facts.leasesLive>0)return {decision:'prediction_busy',detail:facts.leases.filter(row=>row.live).map(row=>row.name+'@'+row.expiresAt).join(','),next:item.version};
 if(facts.intents>0)return {decision:'prediction_intent_in_flight',next:item.version};
 return {decision:'apply',next:item.version};
}
// AIR-863 review: the window is Predictions-only, so it does NOT use the historical `readState` (all 16 authority markers, controls, metadata sets, catalog counts and global quiet facts). It reads the schema
// contract and the full schema definition (verified against the pinned reference, unchanged) and ONLY the two affected markers; an unrelated authority or control change can neither stop it nor make a committed 0068 uncertain.
const V67_MARKERS=['prediction_domain_authority','prediction_aux_authority'];
async function readStateV67(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  const markers={};
  for(const name of V67_MARKERS)if(tables.has(name))markers[name]=sortedRows(await rowsOf(binding,'SELECT * FROM '+name));
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers,control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV67(binding,opts){
 const state=await readStateV67(binding);
 state.windowFacts=await windowFactsV67(binding,state,opts);
 state.chain=chainReportV67(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV67=state=>({markersDigest:sha256(stable(state.markers||null)),facts:state.windowFacts?{rows:state.windowFacts.rows,counts:state.windowFacts.counts,intents:state.windowFacts.intents,leases:state.windowFacts.leases}:null});
const v67View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v67',chain:state.chain,
 markers:Object.fromEntries(['prediction_domain_authority','prediction_aux_authority'].map(name=>[name,state.markers?.[name]??null])),
 facts:state.windowFacts,inert:{ok:inertProblemsV67(state).length===0,problems:inertProblemsV67(state)},beforeImage:imageOfV67(state)}:null;
async function executeV67(command,{binding,ctx,params,clock,root}){
 ctx.window='v67';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV67(binding,{clock,root});
 const digest=v67ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V67_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V67_END).sort();
  return {operation:'status',window:'v67',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v67ReferenceSha256(root),filesPinned:pins,
   files:V67_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v67View(current),
   plan:{68:{remaining:current.schemaVersion===null?null:current.schemaVersion<68?[68]:[],...decideV67(current,{through:68})}},
   unobservable:['the Predictions runner and batch Scheduled Tasks (external; only their D1 leases are visible)','an in-flight Worker request that has not taken a D1 lease or an intent yet','Workflow instances','deployed Worker version','D1 account and UUID, checked by the transport'],
   externalValidity:'The apply re-reads the Predictions facts (live leases by real expiry, in-flight R2 put intents, both markers, the CAS rows, the recovery revision and the table high-water marks) immediately before the batch, after the Time Travel bookmark. The external proof that no Prediction Scheduled Task is running is the --quiet-until expiry of the owner plan; the operator cannot see it.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V67_MANIFEST[0];
 const verdict=decideV67(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v67',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v67View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v67View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 if(!Number.isFinite(params.quietUntilMs)||boundaryMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before68:mark};}
 const fresh=await readV67(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v67View(fresh),beforeImage:imageOfV67(current)});
 const again=decideV67(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v67View(fresh),beforeImage:imageOfV67(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(sendMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(preservedProblemsV67(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v67View(fresh),beforeImage:imageOfV67(current)});
 current=fresh;
 ctx.beforeImage=imageOfV67(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV67(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state (version, chain, preserved facts, no new object) may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV67(current,after).length===0&&inertProblemsV67(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v67View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV67(binding,{clock,root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV67(current,after));
 problems.push(...inertProblemsV67(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v67View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v67',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v67View(after)};
}

// ---- AIR-850: one single-file window v68 -> v69 (0069, the availability typed source references E2 of ADR 0248; the E1a schema of AIR-846). The 38..54, v56, v58 and v67 manifests above are not rewritten. ----
// PROVISIONAL PACKAGE: merging this section authorizes nothing and admits no numbered file. `--apply` of this window is the E2 schema apply and needs its own owner L3 GO naming the manifest digest, the operator digest, the quiet-proof expiry and the flag-off observation expiry, after schema delivery Controller admission. The affected writers are the EPG publisher and Discovery (assign, replay and, after E3, the binder), so the window reads only the Availability facts below (authority pointer/generation, stage presence and active claims, show/stage counts and reference counts, the Discovery lease by real expiry; the lease token never leaves this function): no global quiet ritual, no whole-platform state read. Completed stages are retained history and never block; only an actually active publication claim does. The serving Worker's effective AVAILABILITY_SOURCE_REFS is outside D1: the Controller's existing safe flag observation, attested by --flag-off-until, is the dormant-boundary proof; the operator cannot see the Worker environment and invents no control plane. Everything else (one atomic batch, pinned bytes, bookmark, fresh reread, readback, stop on unknown) is the v67 pattern.
export const V68_BASE=68;
export const V68_END=69;
export const V68_TARGETS=[69];
export const V68_REFERENCE_FILE='scripts/d1-migration-window-v68-reference.json';
export const V68_MANIFEST=[
 step(69,'availability_source_refs','537b9559dbfbd0c8e9491b78c60151e3c931b69d','15ed953917dd434d8c0fde958ae361b8eca55d990ab19b0a2199af1c533e50f0','AIR-850'),
];
export const v68ManifestText=(root=ROOT)=>V68_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv68-reference '+v68ReferenceSha256(root)+'\n';
export const v68ManifestSha256=(root=ROOT)=>sha256(v68ManifestText(root));
export const v68ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V68_REFERENCE_FILE));
export const v68ReferenceSha256=(root=ROOT)=>sha256(v68ReferenceBytes(root));
const v68Cache=new Map();
// The prior accepted AIR-873 alternate, unchanged and not broadened: `canonical_producer_chain` at its derived fingerprint (the table after 0067; neither 0068 nor 0069 touches it), under the recorded V58 owner decision. The same fingerprint is the only accepted one before and after the file. No other object, hash or range is ever accepted.
export function loadV68Reference(root=ROOT){
 const bytes=v68ReferenceBytes(root),key=sha256(bytes);
 if(v68Cache.has(key))return v68Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v68'||data.baseVersion!==V68_BASE||data.endVersion!==V68_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V68_BASE||entry.toVersion!==V68_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V68_BASE,current);
 for(let version=V68_BASE+1;version<=V68_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v68Cache.set(key,loaded);
 return loaded;
}
export function chainReportV68(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V68_BASE||version>V68_END)return empty;
 const {at,transient:transientNames}=loadV68Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V68_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V68_END;v++)if(at.get(v).has(name)&&!at.get(V68_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The inert-state probe of E1a/E1b, the same text as SOURCE_REFS_PROBE_SQL in src/discovery-authority.js and src/published-epg.js, inlined so the operator stays standalone.
const AVAILABILITY_REFS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
// The Availability facts of the window. Counts and codes only: the Discovery lease is judged by its real expiry against the clock (a row that exists but has expired, or holds no lease id, is not a writer) and its token never leaves this function. Completed stages are retained history: `published-epg.js` marks a stage `published` and keeps it forever, so the total stage count is a preservation fact and never a blocker. Only an actually active claim blocks — a `loading`/`validated` stage whose claim has not expired (a NULL expiry proves nothing and counts as active): the apply waits for its natural completion or expiry instead of racing the publish commit, and preservation across the reread catches anything that moved meanwhile. An expired interrupted stage does not block: the E1a proof carries it across the additive schema and it resumes reference-less.
async function windowFactsV68(binding,state,{clock}){
 const tables=new Set(state.tables);
 const nowMs=clock();
 if(!Number.isFinite(nowMs))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 const facts={authority:null,stageCount:null,stageActive:null,showRows:null,stageRows:null,discoveryLease:null,discoveryLive:null,refsProbe:null,showRefs:null,stageRefs:null};
 if(tables.has('published_epg_authority')){
  const rows=await rowsOf(binding,'SELECT programme_run_id, generation FROM published_epg_authority');
  facts.authority=rows.length===1?{programmeRunId:rows[0].programme_run_id===null?null:String(rows[0].programme_run_id),generation:num(rows[0].generation)}:null;
 }
 if(tables.has('published_epg_stage')){
  facts.stageCount=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_stage','n')).n;
  facts.stageActive=(await factOf(binding,"SELECT COUNT(*) AS n FROM published_epg_stage WHERE state IN ('loading','validated') AND (claim_expires_at IS NULL OR claim_expires_at > "+Math.floor(nowMs)+")",'n')).n;
 }
 if(tables.has('published_epg_show'))facts.showRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_show','n')).n;
 if(tables.has('published_epg_stage_row'))facts.stageRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_stage_row','n')).n;
 if(tables.has('discovery_lease')){
  const rows=await rowsOf(binding,'SELECT lease_id, expires_at FROM discovery_lease WHERE id = 1');
  if(rows.length===1){
   const expiresAt=num(rows[0].expires_at),held=rows[0].lease_id!==null&&rows[0].lease_id!==undefined;
   facts.discoveryLease={held,expiresAt};
   facts.discoveryLive=!held?0:(Number.isFinite(expiresAt)?(expiresAt>nowMs?1:0):null);
  }
 }
 facts.refsProbe=(await factOf(binding,AVAILABILITY_REFS_PROBE_SQL,'n')).n;
 if(facts.refsProbe===2){
  facts.showRefs=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_show WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL','n')).n;
  facts.stageRefs=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL','n')).n;
 }
 return facts;
}
// What the file must leave untouched in the window: the published authority row (pointer and generation), the show/stage counts and the stage presence.
const preservedProblemsV68=(before,after)=>{
 const problems=[];
 if(stable(before.windowFacts?.authority)!==stable(after.windowFacts?.authority))problems.push('authority');
 for(const key of ['stageCount','showRows','stageRows'])if(before.windowFacts?.[key]!==after.windowFacts?.[key])problems.push(key);
 return problems;
};
// Inert: before the file no typed-reference column exists (the probe counts zero; the chain report says the same by definition); after it both tables carry the columns, every pre-existing row is still reference-less, and the authority is a single row.
export function inertProblemsV68(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(!facts.authority)problems.push('authority:not_single_row');
 if(version>=V68_END){
  if(facts.refsProbe!==2)problems.push('refs_probe:not_two');
  if(facts.showRefs!==0)problems.push('show_refs_not_empty');
  if(facts.stageRefs!==0)problems.push('stage_refs_not_empty');
 }else if(facts.refsProbe!==0)problems.push('refs_present_early');
 return problems;
}
export function decideV68(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V68_BASE||version>V68_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V68_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V68_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||!facts.authority||facts.stageCount===null||facts.stageActive===null||facts.showRows===null||facts.stageRows===null||!facts.discoveryLease||facts.discoveryLive===null||facts.discoveryLive===undefined)return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV68(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 if(facts.stageActive>0)return {decision:'publish_stage_present',detail:'activeStages='+facts.stageActive,next:item.version};
 if(facts.discoveryLive>0)return {decision:'discovery_busy',detail:'discovery_lease@'+facts.discoveryLease.expiresAt,next:item.version};
 return {decision:'apply',next:item.version};
}
// The window is Availability-only, so it does NOT use the historical `readState` (all 16 authority markers, controls, metadata sets, catalog counts and global quiet facts). It reads the schema contract and the full schema definition (verified against the pinned reference, unchanged) and only the Availability facts above; an unrelated authority or control change can neither stop it nor make a committed 0069 uncertain.
async function readStateV68(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV68(binding,opts){
 const state=await readStateV68(binding);
 state.windowFacts=await windowFactsV68(binding,state,opts);
 state.chain=chainReportV68(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV68=state=>({authority:state.windowFacts?state.windowFacts.authority:null,facts:state.windowFacts?{stageCount:state.windowFacts.stageCount,stageActive:state.windowFacts.stageActive,showRows:state.windowFacts.showRows,stageRows:state.windowFacts.stageRows,refsProbe:state.windowFacts.refsProbe,showRefs:state.windowFacts.showRefs,stageRefs:state.windowFacts.stageRefs}:null});
const v68View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v68',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV68(state).length===0,problems:inertProblemsV68(state)},beforeImage:imageOfV68(state)}:null;
async function executeV68(command,{binding,ctx,params,clock,root}){
 ctx.window='v68';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV68(binding,{clock,root});
 const digest=v68ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V68_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V68_END).sort();
  return {operation:'status',window:'v68',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v68ReferenceSha256(root),filesPinned:pins,
   files:V68_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v68View(current),
   plan:{69:{remaining:current.schemaVersion===null?null:current.schemaVersion<69?[69]:[],...decideV68(current,{through:69})}},
   unobservable:['an in-flight EPG publish that has not yet written its stage row','an in-flight Worker request that has not taken the Discovery lease yet','Workflow instances','Scheduled Tasks','deployed Worker version','the serving Worker\'s effective AVAILABILITY_SOURCE_REFS (outside D1; only the Controller attestation behind --flag-off-until proves it)','D1 account and UUID, checked by the transport'],
   externalValidity:'The apply re-reads the Availability facts (authority pointer/generation, stage presence, show/stage counts, reference counts, the Discovery lease by real expiry) immediately before the batch, after the Time Travel bookmark. The external proofs are the --quiet-until expiry (no EPG publish commit or Discovery assignment in the batch-plus-readback interval) and the --flag-off-until expiry (the serving Worker\'s effective AVAILABILITY_SOURCE_REFS read off through the existing safe flag observation); the operator cannot see either and refuses when an expiry has passed.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V68_MANIFEST[0];
 const verdict=decideV68(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v68',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v68View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v68View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 if(!Number.isFinite(params.quietUntilMs)||boundaryMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(!Number.isFinite(params.flagOffUntilMs)||boundaryMs>=params.flagOffUntilMs)throw new OperatorStop('flag_proof_expired',3,{applied:[],file:path.basename(item.file)});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before69:mark};}
 const fresh=await readV68(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v68View(fresh),beforeImage:imageOfV68(current)});
 const again=decideV68(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v68View(fresh),beforeImage:imageOfV68(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(sendMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(sendMs>=params.flagOffUntilMs)throw new OperatorStop('flag_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(preservedProblemsV68(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v68View(fresh),beforeImage:imageOfV68(current)});
 current=fresh;
 ctx.beforeImage=imageOfV68(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV68(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state (version, chain, preserved facts, no new object) may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV68(current,after).length===0&&inertProblemsV68(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v68View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV68(binding,{clock,root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV68(current,after));
 problems.push(...inertProblemsV68(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v68View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v68',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v68View(after)};
}

// ---- AIR-794: one single-file window v69 -> v70 (0070, the Events history import manifest of ADR 0240 decision 8 H1; the AIR-793 staged carrier). The 38..54, v56, v58, v67 and v68 manifests above are not rewritten. ----
// PROVISIONAL PACKAGE: merging this section authorizes nothing and admits no numbered file. `--apply` of this window is the AIR-794 schema apply and needs its own owner L3 GO naming the manifest digest and the operator digest, after schema delivery Controller admission. The file is compatible additive — four empty STRICT tables, four indexes and eight guards on the new tables only, no existing row rewritten except the schema_contract bump — so this window needs NO quiet proof and NO flag-off attestation: no Worker writer or reader touches the new tables (the only writer is the offline import tool, run by an operator under its own L3 plan), and every guard sits on a new table, so concurrent ordinary writes to pre-existing tables are not drift and never stop the window. The window reads only the Events facts below (the authority marker, the new-table counts and the journal/record sample counts of the pre-existing Event tables) plus the full schema-definition chain check against the pinned reference: no whole-platform state read, no global row scan. Everything else (pinned bytes, bookmark, fresh reread, one atomic batch, bounded readback, stop on unknown, no blind retry) is the v68 pattern.
export const V69_BASE=69;
export const V69_END=70;
export const V69_TARGETS=[70];
export const V69_REFERENCE_FILE='scripts/d1-migration-window-v69-reference.json';
export const V69_MANIFEST=[
 step(70,'event_history_import','b68370f0083dd19eaf559aedeb1521509fe9dcd2','b370b067653c1c5be15b7a5a59066850a8f6b10904e084d33ae69a405e3849fe','AIR-794'),
];
export const v69ManifestText=(root=ROOT)=>V69_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv69-reference '+v69ReferenceSha256(root)+'\n';
export const v69ManifestSha256=(root=ROOT)=>sha256(v69ManifestText(root));
export const v69ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V69_REFERENCE_FILE));
export const v69ReferenceSha256=(root=ROOT)=>sha256(v69ReferenceBytes(root));
const v69Cache=new Map();
// The prior accepted AIR-873 alternate, unchanged and not broadened: `canonical_producer_chain` at its derived fingerprint (the table after 0067; neither 0068, 0069 nor 0070 touches it), under the recorded V58 owner decision. The same fingerprint is the only accepted one before and after the file. No other object, hash or range is ever accepted.
export function loadV69Reference(root=ROOT){
 const bytes=v69ReferenceBytes(root),key=sha256(bytes);
 if(v69Cache.has(key))return v69Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v69'||data.baseVersion!==V69_BASE||data.endVersion!==V69_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V69_BASE||entry.toVersion!==V69_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V69_BASE,current);
 for(let version=V69_BASE+1;version<=V69_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v69Cache.set(key,loaded);
 return loaded;
}
export function chainReportV69(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V69_BASE||version>V69_END)return empty;
 const {at,transient:transientNames}=loadV69Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V69_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V69_END;v++)if(at.get(v).has(name)&&!at.get(V69_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The Events facts of the window. Counts and codes only. The authority marker must be the single r2/0 row (a switched or absent marker stops the window; the import tool itself refuses any other state). The new-table counts are null before the file (the tables do not exist) and the emptiness proof after it; the event_publication/event_record counts are invariant samples reported in the view, never compared across reads — ordinary concurrent writes to the legacy journal are not drift.
async function windowFactsV69(binding,state){
 const tables=new Set(state.tables);
 const facts={authority:null,passRows:null,manifestRows:null,exceptionRows:null,dispositionRows:null,journalRows:null,recordRows:null};
 if(tables.has('event_authority')){
  const rows=await rowsOf(binding,'SELECT mode, generation FROM event_authority');
  facts.authority=rows.length===1?{mode:rows[0].mode===null?null:String(rows[0].mode),generation:num(rows[0].generation)}:null;
 }
 if(tables.has('event_import_pass'))facts.passRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_import_pass','n')).n;
 if(tables.has('event_import_manifest'))facts.manifestRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_import_manifest','n')).n;
 if(tables.has('event_import_exception'))facts.exceptionRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_import_exception','n')).n;
 if(tables.has('event_import_disposition'))facts.dispositionRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_import_disposition','n')).n;
 if(tables.has('event_publication'))facts.journalRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_publication','n')).n;
 if(tables.has('event_record'))facts.recordRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_record','n')).n;
 return facts;
}
// What the file must leave untouched in the window: the Events authority row (mode and generation). Pre-existing table counts are samples, not fences — this additive file rewrites no row, and ordinary concurrent writes elsewhere are not drift.
const preservedProblemsV69=(before,after)=>{
 const problems=[];
 if(stable(before.windowFacts?.authority)!==stable(after.windowFacts?.authority))problems.push('authority');
 return problems;
};
// Inert: before the file the marker is r2/0 and no manifest table exists (the chain report says the same by definition); after it the marker is unchanged and all four new tables are empty.
export function inertProblemsV69(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(!facts.authority)problems.push('authority:not_single_row');
 else if(facts.authority.mode!=='r2'||facts.authority.generation!==0)problems.push('authority:not_r2_0');
 if(version>=V69_END){
  if(facts.passRows!==0)problems.push('pass_not_empty');
  if(facts.manifestRows!==0)problems.push('manifest_not_empty');
  if(facts.exceptionRows!==0)problems.push('exception_not_empty');
  if(facts.dispositionRows!==0)problems.push('disposition_not_empty');
 }else if(facts.passRows!==null||facts.manifestRows!==null||facts.exceptionRows!==null||facts.dispositionRows!==null)problems.push('manifest_present_early');
 return problems;
}
export function decideV69(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V69_BASE||version>V69_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V69_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V69_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||!facts.authority)return {decision:'state_unreadable',next:item.version};
 if(facts.authority.mode!=='r2'||facts.authority.generation!==0)return {decision:'authority_not_r2',detail:'mode='+facts.authority.mode+',generation='+facts.authority.generation,next:item.version};
 const inert=inertProblemsV69(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 return {decision:'apply',next:item.version};
}
// The window is Events-manifest-only, so it does NOT use the historical `readState` (all 16 authority markers, controls, metadata sets, catalog counts and global quiet facts). It reads the schema contract and the full schema definition (verified against the pinned reference, unchanged) and only the Events facts above; an unrelated authority or control change can neither stop it nor make a committed 0070 uncertain.
async function readStateV69(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV69(binding,opts){
 const state=await readStateV69(binding);
 state.windowFacts=await windowFactsV69(binding,state);
 state.chain=chainReportV69(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV69=state=>({authority:state.windowFacts?state.windowFacts.authority:null,facts:state.windowFacts?{passRows:state.windowFacts.passRows,manifestRows:state.windowFacts.manifestRows,exceptionRows:state.windowFacts.exceptionRows,dispositionRows:state.windowFacts.dispositionRows,journalRows:state.windowFacts.journalRows,recordRows:state.windowFacts.recordRows}:null});
const v69View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v69',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV69(state).length===0,problems:inertProblemsV69(state)},beforeImage:imageOfV69(state)}:null;
async function executeV69(command,{binding,ctx,params,clock,root}){
 ctx.window='v69';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV69(binding,{clock,root});
 const digest=v69ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V69_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V69_END).sort();
  return {operation:'status',window:'v69',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v69ReferenceSha256(root),filesPinned:pins,
   files:V69_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v69View(current),
   plan:{70:{remaining:current.schemaVersion===null?null:current.schemaVersion<70?[70]:[],...decideV69(current,{through:70})}},
   unobservable:['Workflow instances','Scheduled Tasks','deployed Worker version','D1 account and UUID, checked by the transport','the offline import tool (no Worker path reaches the new tables; an operator-run import between the observations would surface as non-empty new tables at the reread)'],
   externalValidity:'No quiet proof and no flag attestation: the file adds empty objects on new tables only and rewrites no existing row except the schema_contract bump, so ordinary concurrent writes to pre-existing tables are not drift. The apply re-reads the Events facts (authority marker, new-table counts) immediately before the batch, after the Time Travel bookmark, and stops on any version, chain or authority change.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V69_MANIFEST[0];
 const verdict=decideV69(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v69',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v69View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v69View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before70:mark};}
 const fresh=await readV69(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v69View(fresh),beforeImage:imageOfV69(current)});
 const again=decideV69(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:verdict.detail}:{}),state:v69View(fresh),beforeImage:imageOfV69(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV69(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v69View(fresh),beforeImage:imageOfV69(current)});
 current=fresh;
 ctx.beforeImage=imageOfV69(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV69(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state (version, chain, preserved marker, inert) may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV69(current,after).length===0&&inertProblemsV69(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v69View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV69(binding,{clock,root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV69(current,after));
 problems.push(...inertProblemsV69(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v69View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v69',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v69View(after)};
}

// ---- AIR-813: one single-file window v70 -> v71 (0071, the universal Film enrichment lifecycle objects of ADR 0244 node D5c). The 38..54, v56, v58, v67, v68 and v69 manifests above are not rewritten. ----
// PROVISIONAL PACKAGE: merging this section authorizes nothing and admits no numbered file. `--apply` of this window is the D5c schema apply and needs its own owner L3 GO naming the manifest digest, the operator digest, the quiet-proof expiry and the serving-proof expiry, after schema delivery Controller admission. The affected writers are the Catalog Enrichment domain (its drain, emitters and the Film/Person writers that feed the inbox), so the window reads only the Catalog Enrichment facts below (the control row, the inbox digest excluding `present` rows, the scope digest, state/member/Person-state counts, running ticks, the projection_run lease by real expiry; the lease id never leaves this function): no global quiet ritual, no whole-platform state read. Per the owner decision A of 7 Dec 2026 the serving-side check is the ordinary one: the deployment record (one compatible Worker version at 100%) and every nonterminal Catalog Enrichment Workflow version_id are outside D1, so the Controller attests them behind --serving-until from the ordinary preflight data; the operator cannot see either and invents no control plane. The dormant boundary is in D1 itself: after the file, `universal_enabled` reads off (or no control row exists) and the catch-up table is empty; column presence alone enables no consumer. Everything else (one atomic batch, pinned bytes, bookmark, fresh reread, readback, stop on unknown) is the v68 pattern.
export const V70_BASE=70;
export const V70_END=71;
export const V70_TARGETS=[71];
export const V70_REFERENCE_FILE='scripts/d1-migration-window-v70-reference.json';
export const V70_MANIFEST=[
 step(71,'catalog_enrichment_universal','6943ddea8d45f34855cfdfffd8fa2484ac7e36b4','44cf15968ffcf71a6f40ea11ac2fd96cc75ffdf7afe0b06505ecceddf5fe96d1','AIR-813'),
];
export const v70ManifestText=(root=ROOT)=>V70_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv70-reference '+v70ReferenceSha256(root)+'\n';
export const v70ManifestSha256=(root=ROOT)=>sha256(v70ManifestText(root));
export const v70ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V70_REFERENCE_FILE));
export const v70ReferenceSha256=(root=ROOT)=>sha256(v70ReferenceBytes(root));
const v70Cache=new Map();
// The prior accepted AIR-873 alternate, unchanged and not broadened: `canonical_producer_chain` at its derived fingerprint (the table after 0067; neither 0068, 0069, 0070 nor 0071 touches it), under the recorded V58 owner decision. The same fingerprint is the only accepted one before and after the file. No other object, hash or range is ever accepted.
export function loadV70Reference(root=ROOT){
 const bytes=v70ReferenceBytes(root),key=sha256(bytes);
 if(v70Cache.has(key))return v70Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v70'||data.baseVersion!==V70_BASE||data.endVersion!==V70_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V70_BASE||entry.toVersion!==V70_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V70_BASE,current);
 for(let version=V70_BASE+1;version<=V70_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v70Cache.set(key,loaded);
 return loaded;
}
export function chainReportV70(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V70_BASE||version>V70_END)return empty;
 const {at,transient:transientNames}=loadV70Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V70_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V70_END;v++)if(at.get(v).has(name)&&!at.get(V70_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The Catalog Enrichment facts of the window. Counts, digests and codes only: the drain lease is judged by its real expiry against the clock on the `catalog_enrichment` projection_run row (a row that exists but has expired is not a writer) and its lease id is never selected. The inbox digest excludes `present` rows: before the file there can be none, after it the Film-insert trigger may legitimately add pending ones, and every pre-existing row (Film kinds and the Person kinds of 0065 alike) must survive the rebuild byte for byte. A tick still marked running is reported but does not block on its own: every effect of a drain is fenced by the live lease, so the expired-lease tick writes nothing; the lease is the fence.
async function windowFactsV70(binding,state,{clock}){
 const tables=new Set(state.tables);
 const nowMs=clock();
 if(!Number.isFinite(nowMs))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 const iso=new Date(nowMs).toISOString();
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso))throw new OperatorStop('unknown_state',3,{reason:'clock'});
 const facts={controlRows:null,control:null,universalColumn:null,universalEnabled:null,signalRows:null,signalDigest:null,presentRows:null,scopeDigest:null,personScopeRows:null,stateRows:null,memberRows:null,personStateRows:null,catchupRows:null,ticksRunning:null,leaseLive:null};
 if(tables.has('catalog_enrichment_control')){
  facts.universalColumn=(await columnCount(binding,'catalog_enrichment_control','universal_enabled'))===1?1:0;
  const rows=await rowsOf(binding,'SELECT state, generation, revision FROM catalog_enrichment_control');
  facts.controlRows=rows.length;
  facts.control=rows.length===1?{state:rows[0].state,generation:num(rows[0].generation),revision:num(rows[0].revision)}:null;
  if(facts.universalColumn===1&&rows.length===1)facts.universalEnabled=num((await rowsOf(binding,'SELECT universal_enabled FROM catalog_enrichment_control'))[0].universal_enabled);
 }
 if(tables.has('enrichment_signal')){
  facts.signalRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM enrichment_signal','n')).n;
  facts.presentRows=(await factOf(binding,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind = 'present'",'n')).n;
  facts.signalDigest=await digestOf(binding,"SELECT kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at FROM enrichment_signal WHERE kind <> 'present'");
 }
 if(tables.has('catalog_enrichment_scope')){
  facts.scopeDigest=await digestOf(binding,'SELECT scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at FROM catalog_enrichment_scope');
  facts.personScopeRows=(await factOf(binding,"SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope = 'person'",'n')).n;
 }
 if(tables.has('catalog_enrichment_state'))facts.stateRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_state','n')).n;
 if(tables.has('catalog_enrichment_member'))facts.memberRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_member','n')).n;
 if(tables.has('person_enrichment_state'))facts.personStateRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM person_enrichment_state','n')).n;
 if(tables.has('catalog_enrichment_catchup'))facts.catchupRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup','n')).n;
 if(tables.has('catalog_enrichment_tick'))facts.ticksRunning=(await factOf(binding,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE state NOT IN ('finished','stopped')",'n')).n;
 if(tables.has('projection_run'))facts.leaseLive=(await factOf(binding,"SELECT COUNT(*) AS n FROM projection_run WHERE projection = 'catalog_enrichment' AND lease_id IS NOT NULL AND lease_until > '"+iso+"'",'n')).n;
 return facts;
}
// What the file must leave untouched in the window: the control row (state, generation, revision), every pre-existing inbox row, the scope rows, and the state/member/Person-state counts. The new column reads its default on the existing control row and the trigger may add `present` rows afterwards; neither is a preservation fact.
const preservedProblemsV70=(before,after)=>{
 const problems=[];
 if(before.windowFacts?.controlRows!==after.windowFacts?.controlRows)problems.push('control:rows');
 if(stable(before.windowFacts?.control||null)!==stable(after.windowFacts?.control||null))problems.push('control');
 if(before.windowFacts?.signalDigest!==after.windowFacts?.signalDigest)problems.push('signal_digest');
 if(before.windowFacts?.scopeDigest!==after.windowFacts?.scopeDigest)problems.push('scope_digest');
 for(const key of ['stateRows','memberRows','personStateRows'])if(before.windowFacts?.[key]!==after.windowFacts?.[key])problems.push(key);
 return problems;
};
// Inert: before the file no universal column, catch-up table or `present` row exists (the chain report says the same by definition); after it the column exists and reads off (or no control row exists), the catch-up table is empty, and pre-existing inbox rows are preserved by the readback comparison.
export function inertProblemsV70(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(version>=V70_END){
  if(facts.universalColumn!==1)problems.push('universal_column:absent');
  if(facts.controlRows!==0&&facts.controlRows!==1)problems.push('control:rows');
  if(facts.controlRows===1&&facts.universalEnabled!==0)problems.push('universal_enabled:not_off');
  if(facts.catchupRows!==0)problems.push('catchup:not_empty');
 }else{
  if(facts.universalColumn!==0)problems.push('universal_column:present_early');
  if(facts.catchupRows!==null)problems.push('catchup:present_early');
  if(facts.presentRows!==0)problems.push('present_rows:present_early');
 }
 return problems;
}
export function decideV70(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V70_BASE||version>V70_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V70_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V70_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||facts.controlRows===null||facts.controlRows===undefined||facts.universalColumn===null||facts.universalColumn===undefined||facts.signalDigest===null||facts.signalRows===null||facts.presentRows===null||facts.scopeDigest===null||facts.personScopeRows===null||facts.stateRows===null||facts.memberRows===null||facts.personStateRows===null||facts.leaseLive===null||facts.leaseLive===undefined)return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV70(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 if(facts.leaseLive>0)return {decision:'enrichment_lease_held',detail:'liveLeases='+facts.leaseLive,next:item.version};
 return {decision:'apply',next:item.version};
}
// The window is Catalog-Enrichment-only, so it does NOT use the historical `readState`. It reads the schema contract and the full schema definition (verified against the pinned reference, unchanged) and only the enrichment facts above; an unrelated authority or control change can neither stop it nor make a committed 0071 uncertain.
async function readStateV70(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV70(binding,opts){
 const state=await readStateV70(binding);
 state.windowFacts=await windowFactsV70(binding,state,opts);
 state.chain=chainReportV70(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV70=state=>({controlRows:state.windowFacts?state.windowFacts.controlRows:null,control:state.windowFacts?state.windowFacts.control:null,universalColumn:state.windowFacts?state.windowFacts.universalColumn:null,signalRows:state.windowFacts?state.windowFacts.signalRows:null,presentRows:state.windowFacts?state.windowFacts.presentRows:null,catchupRows:state.windowFacts?state.windowFacts.catchupRows:null,personScopeRows:state.windowFacts?state.windowFacts.personScopeRows:null,ticksRunning:state.windowFacts?state.windowFacts.ticksRunning:null,leaseLive:state.windowFacts?state.windowFacts.leaseLive:null,signalDigest:state.windowFacts?state.windowFacts.signalDigest:null,scopeDigest:state.windowFacts?state.windowFacts.scopeDigest:null,stateRows:state.windowFacts?state.windowFacts.stateRows:null,memberRows:state.windowFacts?state.windowFacts.memberRows:null,personStateRows:state.windowFacts?state.windowFacts.personStateRows:null});
const v70View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v70',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV70(state).length===0,problems:inertProblemsV70(state)},beforeImage:imageOfV70(state)}:null;
async function executeV70(command,{binding,ctx,params,clock,root}){
 ctx.window='v70';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV70(binding,{clock,root});
 const digest=v70ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V70_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V70_END).sort();
  return {operation:'status',window:'v70',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v70ReferenceSha256(root),filesPinned:pins,
   files:V70_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v70View(current),
   plan:{71:{remaining:current.schemaVersion===null?null:current.schemaVersion<71?[71]:[],...decideV70(current,{through:71})}},
   unobservable:['an in-flight Catalog Enrichment drain that has not taken the projection_run lease yet','Workflow instances and their version_id (only the Controller attestation behind --serving-until proves every nonterminal Catalog Enrichment Workflow runs a compatible serving version)','Scheduled Tasks','deployed Worker version and traffic routing (only the Controller attestation behind --serving-until proves the ordinary deployment record: one compatible version at 100%)','D1 account and UUID, checked by the transport'],
   externalValidity:'The apply re-reads the Catalog Enrichment facts (control row, inbox digest excluding present rows, scope digest, state/member/Person-state counts, running ticks, the projection_run lease by real expiry) immediately before the batch, after the Time Travel bookmark. The external proofs are the --quiet-until expiry (no Catalog Enrichment consumption or signal emission commits in the batch-plus-readback interval) and the --serving-until expiry (the Controller observed immediately before the apply: the ordinary deployment record with one compatible Worker version at 100% and every nonterminal Catalog Enrichment Workflow instance on a compatible version_id, reusing the ordinary preflight data; only on a real conflict does the apply stop and recheck after natural completion). The operator cannot see either and refuses when an expiry has passed.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V70_MANIFEST[0];
 const verdict=decideV70(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v70',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v70View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v70View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 if(!Number.isFinite(params.quietUntilMs)||boundaryMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(!Number.isFinite(params.servingUntilMs)||boundaryMs>=params.servingUntilMs)throw new OperatorStop('serving_proof_expired',3,{applied:[],file:path.basename(item.file)});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before71:mark};}
 const fresh=await readV70(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v70View(fresh),beforeImage:imageOfV70(current)});
 const again=decideV70(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v70View(fresh),beforeImage:imageOfV70(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(sendMs>=params.quietUntilMs)throw new OperatorStop('quiet_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(sendMs>=params.servingUntilMs)throw new OperatorStop('serving_proof_expired',3,{applied:[],file:path.basename(item.file)});
 if(preservedProblemsV70(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v70View(fresh),beforeImage:imageOfV70(current)});
 current=fresh;
 ctx.beforeImage=imageOfV70(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV70(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state (version, chain, preserved facts, no new object) may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV70(current,after).length===0&&inertProblemsV70(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v70View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV70(binding,{clock,root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV70(current,after));
 problems.push(...inertProblemsV70(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v70View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v70',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v70View(after)};
}

// ---- AIR-727: one single-file window v71 -> v72 (0072, the measured EPG outcome freeze payload carrier of ADR 0244 decision 20, node D3). The 38..54, v56, v58, v67, v68, v69 and v70 manifests above are not rewritten. ----
// PROVISIONAL PACKAGE: merging this section authorizes nothing and admits no numbered file beyond the Controller's admission. `--apply` of this window is the AIR-727 outcome payload schema apply and needs its own owner L3 GO naming the manifest digest, the operator digest, the exact UUID and the reference pin, after schema delivery Controller admission. The file is compatible additive: one nullable column, one index and one trigger on the existing `canonical_producer_outcome` table, no existing row rewritten except the schema_contract bump, so this window needs NO quiet proof, NO flag-off attestation and NO serving attestation: ordinary concurrent producer inserts and delivery updates are not drift and never stop the window. The window reads only the outcome facts below (the payload column/index/trigger presence, the measure gate row and a bounded retained-row sample compared by identity and immutable fields) plus the full schema-definition chain check against the pinned reference: no whole-platform state read, no global row scan. The rollout floor (a #1364-compatible serving version: a pre-#1364 probe counts exactly 8 outcome objects and reads the 10 after the file as invalid) is an ordinary deployment-record check the Controller records in the GO, not an operator input; the operator cannot see the Worker fleet and invents no control plane. Everything else (pinned bytes, bookmark, fresh reread, one atomic batch, bounded readback, stop on unknown, no blind retry) is the v68 pattern.
export const V71_BASE=71;
export const V71_END=72;
export const V71_TARGETS=[72];
export const V71_REFERENCE_FILE='scripts/d1-migration-window-v71-reference.json';
export const V71_MANIFEST=[
 step(72,'canonical_producer_outcome_provenance','08f860ee9051e83b13cc331f35f423706886b4c1','aa9f5abe0ad41bcf68da889dd243c9b0a0e399378577f3fac2bed0adc00e07da','AIR-727'),
];
export const v71ManifestText=(root=ROOT)=>V71_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv71-reference '+v71ReferenceSha256(root)+'\n';
export const v71ManifestSha256=(root=ROOT)=>sha256(v71ManifestText(root));
export const v71ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V71_REFERENCE_FILE));
export const v71ReferenceSha256=(root=ROOT)=>sha256(v71ReferenceBytes(root));
const v71Cache=new Map();
// The prior accepted AIR-873 alternate, unchanged and not broadened: `canonical_producer_chain` at its derived fingerprint (the table after 0067; none of 0068, 0069, 0070, 0071 nor 0072 touches it), under the recorded V58 owner decision. The same fingerprint is the only accepted one before and after the file. No other object, hash or range is ever accepted.
export function loadV71Reference(root=ROOT){
 const bytes=v71ReferenceBytes(root),key=sha256(bytes);
 if(v71Cache.has(key))return v71Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v71'||data.baseVersion!==V71_BASE||data.endVersion!==V71_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V71_BASE||entry.toVersion!==V71_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V71_BASE,current);
 for(let version=V71_BASE+1;version<=V71_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v71Cache.set(key,loaded);
 return loaded;
}
export function chainReportV71(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V71_BASE||version>V71_END)return empty;
 const {at,transient:transientNames}=loadV71Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V71_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V71_END;v++)if(at.get(v).has(name)&&!at.get(V71_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The outcome facts of the window. Counts, digests and codes only. The retained-row sample is the first SAMPLE_ROWS_V71 outcome rows by rowid (the table is append-only: its no-delete trigger means the first rows never change position), fixed once at the first read as `sampleMaxRowid` and then re-read on exactly that bound; it is compared by rowid and every immutable column (all columns except the delivery-owned state, attempts, next_attempt_at and delivered_at, and the new payload). Legitimate online producer inserts and delivery updates around the atomic DDL are not drift: the total row count is reported, never compared. The column list comes from the table's own definition and is validated as identifiers before it is used.
export const SAMPLE_ROWS_V71=200;
const DELIVERY_COLUMNS_V71=['state','attempts','next_attempt_at','delivered_at','provenance_json'];
async function windowFactsV71(binding,state,{sampleMaxRowid}={}){
 const tables=new Set(state.tables);
 const facts={outcomeTable:tables.has('canonical_producer_outcome')?1:0,payloadColumn:null,lineageIndex:null,immutableTrigger:null,gate:null,totalRows:null,sampleMaxRowid:null,sampleRows:null,sampleDigest:null,samplePayloadRows:null};
 if(tables.has('film_metadata_provenance_control')&&(await columnCount(binding,'film_metadata_provenance_control','measure_gate'))===1){
  const rows=await rowsOf(binding,'SELECT measure_gate, measure_gate_revision FROM film_metadata_provenance_control');
  facts.gate=rows.length===1?{mode:rows[0].measure_gate===null?null:String(rows[0].measure_gate),revision:num(rows[0].measure_gate_revision)}:null;
 }
 if(!facts.outcomeTable)return facts;
 facts.payloadColumn=(await columnCount(binding,'canonical_producer_outcome','provenance_json'))===1?1:0;
 facts.lineageIndex=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'canonical_producer_outcome_lineage' AND tbl_name = 'canonical_producer_outcome'",'n')).n;
 facts.immutableTrigger=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'canonical_producer_outcome_provenance_immutable' AND tbl_name = 'canonical_producer_outcome'",'n')).n;
 facts.totalRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_outcome','n')).n;
 let bound=sampleMaxRowid;
 if(bound===undefined){
  const row=await rowsOf(binding,'SELECT MAX(rowid) AS m FROM (SELECT rowid FROM canonical_producer_outcome ORDER BY rowid LIMIT '+SAMPLE_ROWS_V71+')');
  const value=row.length===1?row[0].m:undefined;
  if(row.length!==1||value===undefined||(value!==null&&!Number.isInteger(Number(value))))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
  bound=value===null?null:Number(value);
 }
 facts.sampleMaxRowid=bound;
 if(bound===null){facts.sampleRows=0;facts.sampleDigest=sha256(stable([]));facts.samplePayloadRows=facts.payloadColumn===1?0:null;return facts;}
 const columns=(await rowsOf(binding,"SELECT name FROM pragma_table_info('canonical_producer_outcome') ORDER BY cid")).map(row=>String(row.name)).filter(name=>!DELIVERY_COLUMNS_V71.includes(name));
 if(!columns.length||columns.some(name=>!/^[a-z_][a-z0-9_]*$/.test(name))||!Number.isInteger(bound))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 facts.sampleRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_outcome WHERE rowid <= '+bound,'n')).n;
 facts.sampleDigest=await digestOf(binding,'SELECT rowid AS _rowid, '+columns.join(', ')+' FROM canonical_producer_outcome WHERE rowid <= '+bound+' ORDER BY rowid');
 if(facts.payloadColumn===1)facts.samplePayloadRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_outcome WHERE rowid <= '+bound+' AND provenance_json IS NOT NULL','n')).n;
 return facts;
}
// What the file must leave untouched in the window: the measure gate row (mode and revision) and the retained sample (rowid and every immutable column, and its size). Rows appended or delivered after the before-image are not preservation facts.
const preservedProblemsV71=(before,after)=>{
 const problems=[];
 if(stable(before.windowFacts?.gate||null)!==stable(after.windowFacts?.gate||null))problems.push('gate');
 if(before.windowFacts?.sampleRows!==after.windowFacts?.sampleRows)problems.push('sample_rows');
 if(before.windowFacts?.sampleDigest!==after.windowFacts?.sampleDigest)problems.push('sample_digest');
 return problems;
};
// Inert: the gate reads `off` throughout (D4 is separate). Before the file the payload column, the lineage index and the immutability trigger do not exist (the chain report says the same by definition); after it all three exist and no retained pre-existing row carries a payload (zero backfill).
export function inertProblemsV71(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(!facts.gate)problems.push('gate:not_single_row');
 else if(facts.gate.mode!=='off')problems.push('gate:not_off');
 if(version>=V71_END){
  if(facts.payloadColumn!==1)problems.push('payload_column:absent');
  if(facts.lineageIndex!==1)problems.push('lineage_index:absent');
  if(facts.immutableTrigger!==1)problems.push('immutable_trigger:absent');
  if(facts.samplePayloadRows!==0)problems.push('sample_payload:backfilled');
 }else{
  if(facts.payloadColumn!==0)problems.push('payload_column:present_early');
  if(facts.lineageIndex!==0)problems.push('lineage_index:present_early');
  if(facts.immutableTrigger!==0)problems.push('immutable_trigger:present_early');
 }
 return problems;
}
export function decideV71(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V71_BASE||version>V71_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V71_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V71_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||facts.outcomeTable!==1||!facts.gate||facts.payloadColumn===null||facts.sampleDigest===null)return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV71(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 return {decision:'apply',next:item.version};
}
// The window is outcome-payload-only, so it does NOT use the historical `readState` (all 16 authority markers, controls, metadata sets, catalog counts and global quiet facts). It reads the schema contract and the full schema definition (verified against the pinned reference, unchanged) and only the outcome facts above; an unrelated authority or control change can neither stop it nor make a committed 0072 uncertain.
async function readStateV71(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV71(binding,opts){
 const state=await readStateV71(binding);
 state.windowFacts=await windowFactsV71(binding,state,{sampleMaxRowid:opts.sampleMaxRowid});
 state.chain=chainReportV71(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV71=state=>({gate:state.windowFacts?state.windowFacts.gate:null,facts:state.windowFacts?{payloadColumn:state.windowFacts.payloadColumn,lineageIndex:state.windowFacts.lineageIndex,immutableTrigger:state.windowFacts.immutableTrigger,totalRows:state.windowFacts.totalRows,sampleMaxRowid:state.windowFacts.sampleMaxRowid,sampleRows:state.windowFacts.sampleRows,sampleDigest:state.windowFacts.sampleDigest,samplePayloadRows:state.windowFacts.samplePayloadRows}:null});
const v71View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v71',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV71(state).length===0,problems:inertProblemsV71(state)},beforeImage:imageOfV71(state)}:null;
async function executeV71(command,{binding,ctx,params,clock,root}){
 ctx.window='v71';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV71(binding,{clock,root});
 const digest=v71ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V71_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V71_END).sort();
  return {operation:'status',window:'v71',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v71ReferenceSha256(root),filesPinned:pins,
   files:V71_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v71View(current),
   plan:{72:{remaining:current.schemaVersion===null?null:current.schemaVersion<72?[72]:[],...decideV71(current,{through:72})}},
   unobservable:['Workflow instances and their version_id (the rollout floor is a Controller-recorded deployment-record check, not an operator input)','Scheduled Tasks','deployed Worker version and traffic routing','D1 account and UUID, checked by the transport'],
   externalValidity:'No quiet proof, no flag attestation and no serving attestation: the file adds one nullable column, one index and one trigger on the existing outcome table and rewrites no existing row except the schema_contract bump, so ordinary concurrent producer inserts and delivery updates are not drift. The apply re-reads the outcome facts (payload column/index/trigger presence, the measure gate row, the retained-row sample by rowid and immutable columns) immediately before the batch, after the Time Travel bookmark, and stops on any version, chain, gate or sample change. A pre-#1364 serving version would read the 10 outcome objects as invalid: the Controller records the #1364-compatible rollout floor in the GO.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V71_MANIFEST[0];
 const verdict=decideV71(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v71',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v71View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v71View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before72:mark};}
 const fresh=await readV71(binding,{clock,root,sampleMaxRowid:current.windowFacts.sampleMaxRowid});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v71View(fresh),beforeImage:imageOfV71(current)});
 const again=decideV71(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:verdict.detail}:{}),state:v71View(fresh),beforeImage:imageOfV71(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV71(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v71View(fresh),beforeImage:imageOfV71(current)});
 current=fresh;
 ctx.beforeImage=imageOfV71(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV71(binding,{clock,root,sampleMaxRowid:current.windowFacts.sampleMaxRowid});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state (version, chain, preserved marker, inert) may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV71(current,after).length===0&&inertProblemsV71(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v71View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV71(binding,{clock,root,sampleMaxRowid:current.windowFacts.sampleMaxRowid});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV71(current,after));
 problems.push(...inertProblemsV71(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v71View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v71',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v71View(after)};
}

// ---- AIR-720: one single-file window v73 -> v74 (0074, the exceptional sealed-generation Event staging of ADR 0240 decision 7). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window is the AIR-720 staging schema apply and needs its own owner-approved L3 operation naming the manifest digest, the operator digest, the exact UUID and the reference pin, after the schema delivery gate (docs/runbooks/events-staging-apply.md). The file is inert: it creates EMPTY tables, triggers and indexes and re-creates the five 0059 insert/delete guards under the same names; it writes no Event row and never touches the Events authority marker.
export const V73_BASE=73;
export const V73_END=74;
export const V73_TARGETS=[74];
export const V73_REFERENCE_FILE='scripts/d1-migration-window-v73-reference.json';
export const V73_MANIFEST=[
 step(74,'event_generation_staging','5741aa2f5546959bebc7e10904e394879cc111a4','467a73706ec04f919f1ec5cabf544b64bf316d41ba21ac418eca0229ef9c9214','AIR-720'),
];
export const v73ManifestText=(root=ROOT)=>V73_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv73-reference '+v73ReferenceSha256(root)+'\n';
export const v73ManifestSha256=(root=ROOT)=>sha256(v73ManifestText(root));
export const v73ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V73_REFERENCE_FILE));
export const v73ReferenceSha256=(root=ROOT)=>sha256(v73ReferenceBytes(root));
const v73Cache=new Map();
export function loadV73Reference(root=ROOT){
 const bytes=v73ReferenceBytes(root),key=sha256(bytes);
 if(v73Cache.has(key))return v73Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v73'||data.baseVersion!==V73_BASE||data.endVersion!==V73_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V73_BASE||entry.toVersion!==V73_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V73_BASE,current);
 for(let version=V73_BASE+1;version<=V73_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v73Cache.set(key,loaded);
 return loaded;
}
export function chainReportV73(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V73_BASE||version>V73_END)return empty;
 const {at,transient:transientNames}=loadV73Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V73_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V73_END;v++)if(at.get(v).has(name)&&!at.get(V73_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The window facts: counts and codes only. The Events authority row is the preserved fact (the file never writes it); the staging objects and the stage set rows are the inert facts.
const STAGE_OBJECTS_V73=['event_stage','event_stage_open_by_age','event_stage_claimed_by_age','event_stage_insert_guard','event_stage_update_guard','event_stage_no_delete','event_ref_stage_count','event_source_stage_count','event_record_stage_seal'];
async function windowFactsV73(binding,state){
 const tables=new Set(state.tables);
 const facts={eventTables:['event_record','event_ref','event_source','event_legacy_key','event_assert'].filter(name=>tables.has(name)).length,authority:null,stageObjects:null,stageRows:null};
 if(tables.has('event_authority')){
  const rows=await rowsOf(binding,'SELECT mode, generation FROM event_authority WHERE id = 1');
  facts.authority=rows.length===1?{mode:String(rows[0].mode),generation:num(rows[0].generation)}:null;
 }
 facts.stageObjects=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ("+STAGE_OBJECTS_V73.map(name=>"'"+name+"'").join(', ')+")",'n')).n;
 facts.stageRows=tables.has('event_stage')?(await factOf(binding,'SELECT COUNT(*) AS n FROM event_stage','n')).n:null;
 return facts;
}
const preservedProblemsV73=(before,after)=>{
 const problems=[];
 if(stable(before.windowFacts?.authority||null)!==stable(after.windowFacts?.authority||null))problems.push('authority');
 return problems;
};
// Inert: before the file no staging object exists; after it all nine exist and no stage set is open (the staging is opened only by the publisher, never by the file).
export function inertProblemsV73(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(facts.eventTables!==5)problems.push('event_tables:incomplete');
 if(!facts.authority)problems.push('authority:not_single_row');
 if(version>=V73_END){
  if(facts.stageObjects!==STAGE_OBJECTS_V73.length)problems.push('stage_objects:incomplete');
  if(facts.stageRows!==0)problems.push('stage_rows:not_empty');
 }else if(facts.stageObjects!==0)problems.push('stage_objects:present_early');
 return problems;
}
export function decideV73(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V73_BASE||version>V73_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V73_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V73_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||facts.eventTables!==5||!facts.authority||facts.stageObjects===null)return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV73(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 return {decision:'apply',next:item.version};
}
// Like v71, the window reads only the schema contract, the full schema definition (verified against the pinned reference) and the facts above, not the historical `readState`.
async function readStateV73(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV73(binding,opts){
 const state=await readStateV73(binding);
 state.windowFacts=await windowFactsV73(binding,state);
 state.chain=chainReportV73(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV73=state=>({authority:state.windowFacts?state.windowFacts.authority:null,facts:state.windowFacts?{eventTables:state.windowFacts.eventTables,stageObjects:state.windowFacts.stageObjects,stageRows:state.windowFacts.stageRows}:null,schemaVersion:state.schemaVersion});
const v73View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v73',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV73(state).length===0,problems:inertProblemsV73(state)},beforeImage:imageOfV73(state)}:null;
async function executeV73(command,{binding,ctx,params,clock,root}){
 ctx.window='v73';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV73(binding,{clock,root});
 const digest=v73ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V73_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V73_END).sort();
  return {operation:'status',window:'v73',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v73ReferenceSha256(root),filesPinned:pins,
   files:V73_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v73View(current),
   plan:{74:{remaining:current.schemaVersion===null?null:current.schemaVersion<74?[74]:[],...decideV73(current,{through:74})}},
   unobservable:['Workflow instances and their version_id (the rollout floor is a Controller-recorded deployment-record check, not an operator input)','Scheduled Tasks','deployed Worker version and traffic routing','D1 account and UUID, checked by the transport'],
   externalValidity:'No quiet proof and no serving attestation: the file creates empty staging objects and re-creates the five 0059 guards in one batch, writes no Event row and never touches the Events authority marker, so ordinary concurrent publishing is not drift. The apply re-reads the facts and the chain before the single batch and again after it.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V73_MANIFEST[0];
 const verdict=decideV73(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v73',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v73View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v73View(current)});
 const statements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before74:mark};}
 const fresh=await readV73(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v73View(fresh),beforeImage:imageOfV73(current)});
 const again=decideV73(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v73View(fresh),beforeImage:imageOfV73(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV73(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v73View(fresh),beforeImage:imageOfV73(current)});
 current=fresh;
 ctx.beforeImage=imageOfV73(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV73(binding,{clock,root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state may end as "not applied". Everything else is unknown; nothing is retried or restored.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===item.from&&after.chain.verified&&preservedProblemsV73(current,after).length===0&&inertProblemsV73(after).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{file:item.file,fileOutcome:clean?'not_applied':'unknown',applied:[],state:v73View(after),beforeImage:ctx.beforeImage||null});
 }
 let after;
 try{after=await readV73(binding,{clock,root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 const problems=[];
 if(after.schemaVersion!==item.to||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 problems.push(...preservedProblemsV73(current,after));
 problems.push(...inertProblemsV73(after).map(name=>'inert:'+name));
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{file:item.file,fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:v73View(after)});}
 ctx.track('committed');
 done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v73',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v73View(after)};
}

// ---- AIR-924: one single-file window v74 -> v75 (0075, the durable Predictions P8 shadow acknowledgement carrier of ADR 0245 decision 16, node P8/G2). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window is the AIR-924 carrier schema apply and needs its own owner-approved L3 operation naming the manifest digest, the operator digest, the exact UUID and the reference pin, after the schema delivery gate (docs/runbooks/prediction-shadow-ack-0075-apply.md). The file is inert: it creates an EMPTY table and its triggers and enables nothing.
export const V74_BASE=74;
export const V74_END=75;
export const V74_TARGETS=[75];
export const V74_REFERENCE_FILE='scripts/d1-migration-window-v74-reference.json';
export const V74_MANIFEST=[
 step(75,'prediction_shadow_ack','15dc4062fb5da8fda14c3e2e539418a40023203e','1f19027b4f11da661b77202149daee2d3405eeda19129757562281fe3949bace','AIR-924'),
];
export const v74ManifestText=(root=ROOT)=>V74_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv74-reference '+v74ReferenceSha256(root)+'\n';
export const v74ManifestSha256=(root=ROOT)=>sha256(v74ManifestText(root));
export const v74ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V74_REFERENCE_FILE));
export const v74ReferenceSha256=(root=ROOT)=>sha256(v74ReferenceBytes(root));
const v74Cache=new Map();
export function loadV74Reference(root=ROOT){
 const bytes=v74ReferenceBytes(root),key=sha256(bytes);
 if(v74Cache.has(key))return v74Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v74'||data.baseVersion!==V74_BASE||data.endVersion!==V74_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V74_BASE||entry.toVersion!==V74_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V74_BASE,current);
 for(let version=V74_BASE+1;version<=V74_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v74Cache.set(key,loaded);
 return loaded;
}
export function chainReportV74(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V74_BASE||version>V74_END)return empty;
 const {at,transient:transientNames}=loadV74Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V74_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V74_END;v++)if(at.get(v).has(name)&&!at.get(V74_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// The window facts: counts and codes only. Three classes of state are separated (the Controller review of AIR-924):
//  - the P18 CONTROL row and the three authority MARKERS are migration-owned state: any movement of them is an unauthorized change for this window (control: every column; markers: the domain mode, writes,
//    queue_generation and profile_generation, the aux mode and activated_at);
//  - the authority generation counters and the recovery revision are NATURAL monotonic counters: ordinary writers advance them at any time, an increase is never a problem here, a decrease is;
//  - the carrier objects and rows are the inert facts.
// The window enforces ONE agreed safe state, in the atomic in-batch guard as well as the pre and post reads: the control row is open, the journal inactive, not fenced, and the domain writes are open (a held domain is a
// cutover in progress). Any valid mode is accepted because the carrier does not depend on it; the observed markers are reported by `status` so the GO names them, and the guard pins exactly the observed ones.
const PREDECESSOR_TABLES_V74=['prediction_migration_control','prediction_change_commit','prediction_change_journal','prediction_domain_authority','prediction_aux_authority','prediction_recovery_revision'];
const CARRIER_OBJECTS_V74=['prediction_shadow_ack','prediction_shadow_ack_no_delete','prediction_shadow_ack_no_replace','prediction_shadow_ack_initial_state','prediction_shadow_ack_identity_fixed','prediction_shadow_ack_transition'];
async function windowFactsV74(binding,state){
 const tables=new Set(state.tables);
 const facts={predecessorTables:PREDECESSOR_TABLES_V74.filter(name=>tables.has(name)).length,control:null,markers:null,counters:null,carrierObjects:null,carrierRows:null};
 if(PREDECESSOR_TABLES_V74.every(name=>tables.has(name))){
  const rows=await rowsOf(binding,'SELECT state, journal_active, activated_seq, main_gen0, aux_gen0, recovery_rev0, fence_epoch, new_commits, fenced_domain_mode, fenced_aux_mode FROM prediction_migration_control WHERE id = 1');
  const main=await rowsOf(binding,'SELECT mode, writes, generation, queue_generation, profile_generation FROM prediction_domain_authority WHERE id = 1'),aux=await rowsOf(binding,'SELECT mode, generation, activated_at FROM prediction_aux_authority WHERE id = 1'),recovery=await rowsOf(binding,'SELECT revision FROM prediction_recovery_revision WHERE id = 1');
  const nullable=value=>value===null||value===undefined?null:String(value);
  if(rows.length===1)facts.control={state:String(rows[0].state),journalActive:num(rows[0].journal_active),activatedSeq:num(rows[0].activated_seq),gen0:[num(rows[0].main_gen0),num(rows[0].aux_gen0),num(rows[0].recovery_rev0)],fenceEpoch:num(rows[0].fence_epoch),newCommits:num(rows[0].new_commits),fencedDomainMode:nullable(rows[0].fenced_domain_mode),fencedAuxMode:nullable(rows[0].fenced_aux_mode)};
  if(main.length===1&&aux.length===1)facts.markers={domain:{mode:String(main[0].mode),writes:String(main[0].writes)},aux:{mode:String(aux[0].mode),activatedAt:nullable(aux[0].activated_at)}};
  if(main.length===1&&aux.length===1&&recovery.length===1)facts.counters={main:num(main[0].generation),aux:num(aux[0].generation),recovery:num(recovery[0].revision),queue:num(main[0].queue_generation),profile:num(main[0].profile_generation)};
 }
 facts.carrierObjects=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ("+CARRIER_OBJECTS_V74.map(name=>"'"+name+"'").join(', ')+")",'n')).n;
 facts.carrierRows=tables.has('prediction_shadow_ack')?(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_shadow_ack','n')).n:null;
 return facts;
}
// Unauthorized movement between two observations: the control row or a marker moved, or a natural counter went DOWN. A counter that went up is ordinary writer activity and never a problem.
export const preservedProblemsV74=(before,after)=>{
 const problems=[],b=before.windowFacts,a=after.windowFacts;
 if(!b||!a)return ['facts_unreadable'];
 if(stable(b.control||null)!==stable(a.control||null))problems.push('control');
 if(stable(b.markers||null)!==stable(a.markers||null))problems.push('markers');
 if(b.counters&&a.counters){for(const key of ['main','aux','recovery','queue','profile'])if(a.counters[key]<b.counters[key])problems.push('counter_regressed:'+key);}
 else if(stable(b.counters||null)!==stable(a.counters||null))problems.push('counters_unreadable');
 return problems;
};
// Inert and safe: before the file no carrier object exists; after it all six exist and the table is empty (the carrier is written only by the shadow consumer, never by the file). The control row is a single open,
// unfenced row with the journal inactive and neither serving marker fenced. The domain `writes` value is NOT judged: `held` is a normal serving state (src/prediction-d1.js accepts open and held; ADR 0165 correction; the 0068 apply
// recorded d1/held), so any valid value is accepted and pinned to the observed one.
export function inertProblemsV74(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(facts.predecessorTables!==PREDECESSOR_TABLES_V74.length)problems.push('predecessor_tables:incomplete');
 if(!facts.control)problems.push('control:not_single_row');
 else{
  if(facts.control.state!=='open')problems.push('control:not_open');
  if(facts.control.journalActive!==0)problems.push('control:journal_active');
  if(facts.control.fencedDomainMode!==null||facts.control.fencedAuxMode!==null)problems.push('control:fenced');
 }
 if(!facts.markers||!facts.counters)problems.push('markers:not_single_row');
 else{
  if(facts.markers.domain.mode==='fenced'||facts.markers.aux.mode==='fenced')problems.push('markers:fenced');
  if(facts.markers.domain.writes!=='open'&&facts.markers.domain.writes!=='held')problems.push('markers:domain_writes_invalid');
 }
 if(version>=V74_END){
  if(facts.carrierObjects!==CARRIER_OBJECTS_V74.length)problems.push('carrier_objects:incomplete');
  if(facts.carrierRows!==0)problems.push('carrier_rows:not_empty');
 }else if(facts.carrierObjects!==0)problems.push('carrier_objects:present_early');
 return problems;
}
// The atomic in-batch guard: ONE statement placed before the file in the SAME batch (so one transaction). Like the file's own guard it inserts a schema_contract row with id 0, which the id CHECK rejects, and the
// whole batch aborts with zero carrier objects unless the control row and the markers still read exactly as observed immediately before the send AND still satisfy the agreed safe state. The authority and recovery counters (generation, queue/profile generation, revision) are natural: only a lower bound is checked, so ordinary writer increments pass and a regression refuses.
export function guardStatementV74(binding,facts){
 const c=facts.control,m=facts.markers,k=facts.counters;
 // The production window binding refuses every bound parameter (strictBinding), so the observed values are inlined as validated literals: an integer must be a safe non-negative integer, a mode/writes/timestamp
 // must be a plain token (letters, digits, `_ - : . Z`), and `activated_at` NULL is `IS NULL`. Anything else is refused before a statement is built, never quoted into the text.
 const int=value=>{if(!Number.isSafeInteger(value)||value<0)throw new OperatorStop('state_unreadable',3,{reason:'guard_literal'});return String(value);};
 const token=value=>{if(typeof value!=='string'||!/^[A-Za-z0-9_.:-]{1,64}$/.test(value))throw new OperatorStop('state_unreadable',3,{reason:'guard_literal'});return "'"+value+"'";};
 const activated=m.aux.activatedAt===null?'activated_at IS NULL':'activated_at = '+token(m.aux.activatedAt);
 const sql="INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT ("
  +"(SELECT COUNT(*) FROM prediction_migration_control) = 1"
  +" AND EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'open' AND journal_active = 0 AND fenced_domain_mode IS NULL AND fenced_aux_mode IS NULL AND activated_seq = "+int(c.activatedSeq)+" AND main_gen0 = "+int(c.gen0[0])+" AND aux_gen0 = "+int(c.gen0[1])+" AND recovery_rev0 = "+int(c.gen0[2])+" AND fence_epoch = "+int(c.fenceEpoch)+" AND new_commits = "+int(c.newCommits)+")"
  +" AND (SELECT COUNT(*) FROM prediction_domain_authority) = 1"
  +" AND EXISTS (SELECT 1 FROM prediction_domain_authority WHERE id = 1 AND mode = "+token(m.domain.mode)+" AND writes = "+token(m.domain.writes)+" AND generation >= "+int(k.main)+" AND queue_generation >= "+int(k.queue)+" AND profile_generation >= "+int(k.profile)+")"
  +" AND (SELECT COUNT(*) FROM prediction_aux_authority) = 1"
  +" AND EXISTS (SELECT 1 FROM prediction_aux_authority WHERE id = 1 AND mode = "+token(m.aux.mode)+" AND "+activated+" AND generation >= "+int(k.aux)+")"
  +" AND (SELECT COUNT(*) FROM prediction_recovery_revision WHERE revision >= "+int(k.recovery)+") = 1)";
 return binding.prepare(sql).bind();
}
// Transport outcome, proven schema landing and the invariants are three separate facts. `landing` is proven only by a full readback (the exact version, the verified chain and all six carrier objects with no row for
// `landed`; the exact predecessor and no carrier object for `not_landed`); `invariants` is `hold` only when the control row and the markers did not move, no counter regressed and the inert/safe state holds.
export function classifyV74(before,after,item){
 if(!after)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&facts&&facts.carrierObjects===CARRIER_OBJECTS_V74.length&&facts.carrierRows===0;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&facts.carrierObjects===0;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=[...preservedProblemsV74(before,after),...inertProblemsV74(after).map(name=>'inert:'+name)];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV74(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V74_BASE||version>V74_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V74_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const item=V74_MANIFEST[0];
 const facts=state.windowFacts;
 if(!facts||facts.predecessorTables!==PREDECESSOR_TABLES_V74.length||!facts.control||facts.carrierObjects===null)return {decision:'state_unreadable',next:item.version};
 const inert=inertProblemsV74(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(','),next:item.version};
 return {decision:'apply',next:item.version};
}
// Like v71, the window reads only the schema contract, the full schema definition (verified against the pinned reference) and the facts above, not the historical `readState`.
async function readStateV74(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort(),markers:{},control:{},preserved:{},quiet:null,retired:null,chain:null};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV74(binding,opts){
 const state=await readStateV74(binding);
 state.windowFacts=await windowFactsV74(binding,state);
 state.chain=chainReportV74(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV74=state=>({control:state.windowFacts?state.windowFacts.control:null,markers:state.windowFacts?state.windowFacts.markers:null,counters:state.windowFacts?state.windowFacts.counters:null,facts:state.windowFacts?{predecessorTables:state.windowFacts.predecessorTables,carrierObjects:state.windowFacts.carrierObjects,carrierRows:state.windowFacts.carrierRows}:null,schemaVersion:state.schemaVersion});
const v74View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v74',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV74(state).length===0,problems:inertProblemsV74(state)},beforeImage:imageOfV74(state)}:null;
async function executeV74(command,{binding,ctx,params,clock,root}){
 ctx.window='v74';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV74(binding,{clock,root});
 const digest=v74ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V74_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V74_END).sort();
  return {operation:'status',window:'v74',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v74ReferenceSha256(root),filesPinned:pins,
   files:V74_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v74View(current),
   plan:{75:{remaining:current.schemaVersion===null?null:current.schemaVersion<75?[75]:[],...decideV74(current,{through:75})}},
   unobservable:['Workflow instances and their version_id (the rollout floor is a Controller-recorded deployment-record check, not an operator input)','Scheduled Tasks','deployed Worker version and traffic routing','D1 account and UUID, checked by the transport'],
   externalValidity:'No quiet proof and no serving attestation: the file creates one empty carrier table and its triggers, writes no row and never touches the migration control row, the journal, a counter or an authority marker. The apply re-reads the facts (the journal must be inactive) and the chain before the single batch and again after it.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V74_MANIFEST[0];
 const verdict=decideV74(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v74',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v74View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v74View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before75:mark};}
 const fresh=await readV74(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v74View(fresh),beforeImage:imageOfV74(current)});
 const again=decideV74(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v74View(fresh),beforeImage:imageOfV74(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV74(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v74View(fresh),beforeImage:imageOfV74(current)});
 current=fresh;
 ctx.beforeImage=imageOfV74(current);
 // the atomic guard comes first in the SAME batch: a control or marker change after the last read above aborts the whole batch before any DDL
 const statements=[guardStatementV74(binding,current.windowFacts),...fileStatements];
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,verdict)=>{
  const base={file:item.file,transport,landing:verdict.landing,invariants:verdict.invariants,applied:[],state:v74View(after),beforeImage:ctx.beforeImage||null};
  // the exact full readback is kept in `state`; the operator never retries or restores anything
  if(verdict.landing==='landed'&&verdict.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v74',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v74View(after)};
  }
  if(verdict.landing==='landed'&&verdict.invariants==='failed'){ctx.track('committed');throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed',problems:verdict.problems});}
  if(verdict.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied',...(verdict.problems.length?{problems:verdict.problems}:{})});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown',reason:verdict.problems[0]==='readback_unreadable'?'readback_unreadable':'readback_mismatch',problems:verdict.problems});
 };
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV74(binding,{clock,root});}catch{after=null;}
  // `rejected` is a PROVEN statement rejection by the database (the guard or the file's own guard); anything else is a lost response, whose outcome only the readback can classify.
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV74(current,after,item));
 }
 let after=null;
 try{after=await readV74(binding,{clock,root});}catch{after=null;}
 return finish(after,'ok',classifyV74(current,after,item));
}

// ---- AIR-943: one single-file window v75 -> v76 (0076, the Watchlist Discovery receipts of ADR 0232). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window is the AIR-943 schema apply and needs its own owner-approved L3 operation
// (docs/runbooks/watchlist-discovery-receipts-0076-apply.md). Elevated: the file rebuilds watchlist_effect inside the one batch and copies every row. It inserts the wake row off and writes no receipt and no watermark.
export const V75_BASE=75;
export const V75_END=76;
export const V75_TARGETS=[76];
export const V75_REFERENCE_FILE='scripts/d1-migration-window-v75-reference.json';
export const V75_MANIFEST=[
 step(76,'watchlist_discovery_receipts','c9eca4a68c6749a16f166169e24437cb61b7cebf','dc2e3ff2d2af23c5457bd0edafff93437c9f3a0d5a65b04181ee20987736a48d','AIR-943'),
];
const CARRIER_OBJECTS_V75=['watchlist_discovery_wake','watchlist_discovery_wake_forward','watchlist_discovery_wake_no_delete','watchlist_discovery_ack','watchlist_discovery_ack_due','watchlist_discovery_ack_lid','watchlist_discovery_ack_forward','watchlist_discovery_ack_no_delete','watchlist_change_lid','watchlist_effect_handoff','watchlist_discovery_watermark','watchlist_discovery_watermark_forward','watchlist_discovery_watermark_no_delete'];
export const v75ManifestText=(root=ROOT)=>V75_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv75-reference '+v75ReferenceSha256(root)+'\n';
export const v75ManifestSha256=(root=ROOT)=>sha256(v75ManifestText(root));
export const v75ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V75_REFERENCE_FILE));
export const v75ReferenceSha256=(root=ROOT)=>sha256(v75ReferenceBytes(root));
const v75Cache=new Map();
export function loadV75Reference(root=ROOT){
 const bytes=v75ReferenceBytes(root),key=sha256(bytes);
 if(v75Cache.has(key))return v75Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v75'||data.baseVersion!==V75_BASE||data.endVersion!==V75_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V75_BASE||entry.toVersion!==V75_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V75_BASE,current);
 for(let version=V75_BASE+1;version<=V75_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v75Cache.set(key,loaded);
 return loaded;
}
export function chainReportV75(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V75_BASE||version>V75_END)return empty;
 const {at,transient:transientNames}=loadV75Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V75_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V75_END;v++)if(at.get(v).has(name)&&!at.get(V75_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const effectDigestV75=rows=>sha256(JSON.stringify(rows.map(row=>[row.snapshot_id,row.effect,row.status,row.receipt??null,num(row.attempts),row.done_at??null])));
async function windowFactsV75(binding,state){
 const tables=new Set(state.tables);
 const facts={predecessorTables:['watchlist_snapshot','watchlist_effect','watchlist_change','watchlist_current','prediction_shadow_ack'].filter(name=>tables.has(name)).length,authority:null,currentVersion:null,effectDigest:null,effectRows:null,shadowRows:null,carrierObjects:null,wake:null,ackRows:null,watermarkRows:null,scratch:tables.has('watchlist_effect_staged')};
 facts.carrierObjects=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ("+CARRIER_OBJECTS_V75.map(name=>"'"+name+"'").join(', ')+")",'n')).n;
 if(tables.has('watchlist_authority')){
  const rows=await rowsOf(binding,'SELECT mode, generation, writes FROM watchlist_authority WHERE id = 1');
  if(rows.length===1)facts.authority={mode:String(rows[0].mode),generation:num(rows[0].generation),writes:String(rows[0].writes)};
 }
 if(tables.has('watchlist_current')){
  const rows=await rowsOf(binding,'SELECT version FROM watchlist_current WHERE id = 1');
  if(rows.length===1)facts.currentVersion=num(rows[0].version);
 }
 if(tables.has('watchlist_effect')){
  const rows=await rowsOf(binding,'SELECT snapshot_id, effect, status, receipt, attempts, done_at FROM watchlist_effect ORDER BY snapshot_id, effect');
  facts.effectRows=rows.length;
  facts.effectDigest=effectDigestV75(rows);
 }
 if(tables.has('prediction_shadow_ack'))facts.shadowRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM prediction_shadow_ack','n')).n;
 if(tables.has('watchlist_discovery_wake')){
  const rows=await rowsOf(binding,'SELECT mode, generation FROM watchlist_discovery_wake WHERE id = 1');
  facts.wake=rows.length===1?{mode:String(rows[0].mode),generation:num(rows[0].generation)}:null;
  facts.ackRows=tables.has('watchlist_discovery_ack')?(await factOf(binding,'SELECT COUNT(*) AS n FROM watchlist_discovery_ack','n')).n:null;
  facts.watermarkRows=tables.has('watchlist_discovery_watermark')?(await factOf(binding,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark','n')).n:null;
 }
 return facts;
}
export const preservedProblemsV75=(before,after)=>{
 const problems=[],b=before.windowFacts,a=after.windowFacts;
 if(!b||!a)return ['facts_unreadable'];
 if(stable(b.authority||null)!==stable(a.authority||null))problems.push('authority');
 if(b.effectDigest!==a.effectDigest)problems.push('effect_digest');
 if(b.shadowRows!==a.shadowRows)problems.push('shadow_rows');
 if(b.currentVersion!==null&&a.currentVersion!==null&&a.currentVersion<b.currentVersion)problems.push('current_regressed');
 return problems;
};
export function inertProblemsV75(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(facts.predecessorTables!==5)problems.push('predecessor_tables:incomplete');
 if(!facts.authority)problems.push('authority:not_single_row');
 if(facts.currentVersion===null)problems.push('current:not_single_row');
 if(facts.effectDigest===null)problems.push('effect:unreadable');
 if(facts.shadowRows===null)problems.push('shadow:unreadable');
 if(facts.scratch)problems.push('scratch:present');
 if(version>=V75_END){
  if(facts.carrierObjects!==CARRIER_OBJECTS_V75.length)problems.push('carrier_objects:incomplete');
  if(!facts.wake||facts.wake.mode!=='off'||facts.wake.generation!==0)problems.push('wake:not_off');
  if(facts.ackRows!==0)problems.push('ack:not_empty');
  if(facts.watermarkRows!==0)problems.push('watermark:not_empty');
 }else if(facts.carrierObjects!==0||facts.wake)problems.push('carrier_objects:present_early');
 return problems;
}
export function guardStatementV75(binding,facts){
 const a=facts.authority;
 const int=value=>{if(!Number.isSafeInteger(value)||value<0)throw new OperatorStop('state_unreadable',3,{reason:'guard_literal'});return String(value);};
 const token=value=>{if(typeof value!=='string'||!/^[A-Za-z0-9_.:-]{1,64}$/.test(value))throw new OperatorStop('state_unreadable',3,{reason:'guard_literal'});return "'"+value+"'";};
 const sql="INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT ("
  +"(SELECT COUNT(*) FROM watchlist_authority) = 1"
  +" AND EXISTS (SELECT 1 FROM watchlist_authority WHERE id = 1 AND mode = "+token(a.mode)+" AND writes = "+token(a.writes)+" AND generation = "+int(a.generation)+")"
  +" AND (SELECT COUNT(*) FROM watchlist_current WHERE id = 1 AND version >= "+int(facts.currentVersion)+") = 1"
  +" AND (SELECT COUNT(*) FROM prediction_shadow_ack) = "+int(facts.shadowRows)+")";
 return binding.prepare(sql).bind();
}
export function classifyV75(before,after,item){
 if(!after)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&facts&&facts.carrierObjects===CARRIER_OBJECTS_V75.length&&facts.ackRows===0&&facts.watermarkRows===0&&facts.wake&&facts.wake.mode==='off';
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&facts.carrierObjects===0&&!facts.scratch;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=[...preservedProblemsV75(before,after),...inertProblemsV75(after).map(name=>'inert:'+name)];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV75(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V75_BASE||version>V75_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V75_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.carrierObjects===null||facts.effectDigest===null)return {decision:'state_unreadable'};
 const inert=inertProblemsV75(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(',')};
 return {decision:'apply',next:76};
}
async function readStateV75(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort()};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV75(binding,opts){
 const state=await readStateV75(binding);
 state.windowFacts=await windowFactsV75(binding,state);
 state.chain=chainReportV75(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV75=state=>({authority:state.windowFacts?.authority??null,currentVersion:state.windowFacts?.currentVersion??null,effectDigest:state.windowFacts?.effectDigest??null,effectRows:state.windowFacts?.effectRows??null,shadowRows:state.windowFacts?.shadowRows??null,schemaVersion:state.schemaVersion});
const v75View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v75',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV75(state).length===0,problems:inertProblemsV75(state)},beforeImage:imageOfV75(state)}:null;
async function executeV75(command,{binding,ctx,params,clock,root}){
 ctx.window='v75';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV75(binding,{clock,root});
 const digest=v75ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V75_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V75_END).sort();
  return {operation:'status',window:'v75',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v75ReferenceSha256(root),filesPinned:pins,
   files:V75_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v75View(current),
   plan:{76:{remaining:current.schemaVersion===null?null:current.schemaVersion<76?[76]:[],...decideV75(current,{through:76})}},
   unobservable:['Workflow instances','Scheduled Tasks','deployed Worker version','D1 account and UUID, checked by the transport'],
   externalValidity:'No global pause. The file rebuilds watchlist_effect inside one batch and copies the rows visible to that batch. A Watchlist promotion or another writer is not stopped; a row or marker that moves across the batch is a stop, never a retry.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V75_MANIFEST[0];
 const verdict=decideV75(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v75',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v75View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v75View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before76:mark};}
 const fresh=await readV75(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v75View(fresh),beforeImage:imageOfV75(current)});
 const again=decideV75(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v75View(fresh),beforeImage:imageOfV75(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV75(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v75View(fresh),beforeImage:imageOfV75(current)});
 current=fresh;
 ctx.beforeImage=imageOfV75(current);
 const statements=[guardStatementV75(binding,current.windowFacts),...fileStatements];
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,verdict)=>{
  const base={file:item.file,transport,landing:verdict.landing,invariants:verdict.invariants,applied:[],state:v75View(after),beforeImage:ctx.beforeImage||null};
  if(verdict.landing==='landed'&&verdict.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v75',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v75View(after)};
  }
  if(verdict.landing==='landed'&&verdict.invariants==='failed'){ctx.track('committed');throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed',problems:verdict.problems});}
  if(verdict.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied',...(verdict.problems.length?{problems:verdict.problems}:{})});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown',reason:verdict.problems[0]==='readback_unreadable'?'readback_unreadable':'readback_mismatch',problems:verdict.problems});
 };
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV75(binding,{clock,root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV75(current,after,item));
 }
 let after=null;
 try{after=await readV75(binding,{clock,root});}catch{after=null;}
 return finish(after,'ok',classifyV75(current,after,item));
}

// ---- AIR-946 O2b: one single-file window v76 -> v77 (0077, the deferred-repair partial index). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window needs its own owner-approved operation
// (docs/runbooks/catalog-enrichment-repair-index-0077-apply.md). Compatible additive: one partial index, no enrichment row rewritten by the file.
export const V76_BASE=76;
export const V76_END=77;
export const V76_TARGETS=[77];
export const V76_REFERENCE_FILE='scripts/d1-migration-window-v76-reference.json';
export const REPAIR_INDEX='catalog_enrichment_state_repair';
export const V76_MANIFEST=[
 step(77,'catalog_enrichment_repair_index','1a45712b589e9bb0af8baf0227ea5c7f39af6bb3','f6d8219db127b93358d407c550dae0d5383fffbab13d8422dc92f388537c406a','AIR-946'),
];
export const v76ManifestText=(root=ROOT)=>V76_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv76-reference '+v76ReferenceSha256(root)+'\n';
export const v76ManifestSha256=(root=ROOT)=>sha256(v76ManifestText(root));
export const v76ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V76_REFERENCE_FILE));
export const v76ReferenceSha256=(root=ROOT)=>sha256(v76ReferenceBytes(root));
const v76Cache=new Map();
export function loadV76Reference(root=ROOT){
 const bytes=v76ReferenceBytes(root),key=sha256(bytes);
 if(v76Cache.has(key))return v76Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v76'||data.baseVersion!==V76_BASE||data.endVersion!==V76_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V76_BASE||entry.toVersion!==V76_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V76_BASE,current);
 for(let version=V76_BASE+1;version<=V76_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v76Cache.set(key,loaded);
 return loaded;
}
export function chainReportV76(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V76_BASE||version>V76_END)return empty;
 const {at,transient:transientNames}=loadV76Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V76_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V76_END;v++)if(at.get(v).has(name)&&!at.get(V76_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function windowFactsV76(binding,state){
 const index=state.master.find(row=>row.type==='index'&&row.name===REPAIR_INDEX);
 return {repairIndex:index&&index.sql?String(index.sql):null};
}
export function inertProblemsV76(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(version>=V76_END){if(!facts.repairIndex)problems.push('repair_index:absent');}
 else if(facts.repairIndex)problems.push('repair_index:present_early');
 return problems;
}
export function guardStatementV76(binding){
 const sql="INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT ("
  +"(SELECT COUNT(*) FROM schema_contract) = 1"
  +" AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 76)"
  +" AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = '"+REPAIR_INDEX+"'))";
 return binding.prepare(sql).bind();
}
export function classifyV76(before,after,item){
 if(!after)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&facts&&Boolean(facts.repairIndex);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&!facts.repairIndex;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=inertProblemsV76(after).map(name=>'inert:'+name);
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV76(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V76_BASE||version>V76_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V76_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 if(!state.windowFacts)return {decision:'state_unreadable'};
 const inert=inertProblemsV76(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(',')};
 return {decision:'apply',next:77};
}
async function readStateV76(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=new Set(master.filter(row=>row.type==='table').map(row=>row.name));
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables:[...tables].sort()};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
async function readV76(binding,opts){
 const state=await readStateV76(binding);
 state.windowFacts=await windowFactsV76(binding,state);
 state.chain=chainReportV76(state,{root:opts.root||ROOT,alternateDecision:opts.alternateDecision});
 return state;
}
const imageOfV76=state=>({schemaVersion:state.schemaVersion,repairIndex:Boolean(state.windowFacts?.repairIndex)});
const v76View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v76',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV76(state).length===0,problems:inertProblemsV76(state)},beforeImage:imageOfV76(state)}:null;
async function executeV76(command,{binding,ctx,params,clock,root}){
 ctx.window='v76';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV76(binding,{clock,root});
 const digest=v76ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V76_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V76_END).sort();
  return {operation:'status',window:'v76',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v76ReferenceSha256(root),filesPinned:pins,
   files:V76_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v76View(current),
   plan:{77:{remaining:current.schemaVersion===null?null:current.schemaVersion<77?[77]:[],...decideV76(current,{through:77})}},
   unobservable:['Workflow instances','Scheduled Tasks','deployed Worker version','live enrichment row count'],
   externalValidity:'No maintenance pause. Enrichment may insert, update and delete rows during the build. The batch does not compare catalog_enrichment_state row counts. A version that stays 76 is not proof of no landing unless the repair index is also absent; a version of 77 with the index missing or a different definition is unknown and is not retried.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V76_MANIFEST[0];
 const verdict=decideV76(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v76',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v76View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v76View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before77:mark};}
 const fresh=await readV76(binding,{clock,root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v76View(fresh),beforeImage:imageOfV76(current)});
 const again=decideV76(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v76View(fresh),beforeImage:imageOfV76(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 current=fresh;
 ctx.beforeImage=imageOfV76(current);
 const statements=[guardStatementV76(binding),...fileStatements];
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,verdict)=>{
  const base={file:item.file,transport,landing:verdict.landing,invariants:verdict.invariants,applied:[],state:v76View(after),beforeImage:ctx.beforeImage||null};
  if(verdict.landing==='landed'&&verdict.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v76',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v76View(after)};
  }
  if(verdict.landing==='landed'&&verdict.invariants==='failed'){ctx.track('committed');throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed',problems:verdict.problems});}
  if(verdict.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied',...(verdict.problems.length?{problems:verdict.problems}:{})});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown',reason:verdict.problems[0]==='readback_unreadable'?'readback_unreadable':'readback_mismatch',problems:verdict.problems});
 };
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV76(binding,{clock,root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV76(current,after,item));
 }
 let after=null;
 try{after=await readV76(binding,{clock,root});}catch{after=null;}
 return finish(after,'ok',classifyV76(current,after,item));
}

// ---- AIR-944: one single-file window v77 -> v78 (0078, Film discovery order, ADR 0257). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window needs its own owner-approved operation
// (docs/runbooks/film-discovery-order-apply.md). Compatible additive: five nullable columns and one expression index. No film row is rewritten.
export const V77_BASE=77;
export const V77_END=78;
export const V77_TARGETS=[78];
export const V77_REFERENCE_FILE='scripts/d1-migration-window-v77-reference.json';
const DISCOVERY_COLUMNS=['discovered_at_ms','discovery_source','discovery_generation','discovery_programme_run_id','discovery_proof_digest'];
export const V77_MANIFEST=[
 step(78,'film_discovery_order','c9e14d844c6662dc836259256fafe14c5233297a','6983c376765651ba7ec5484cd2dfe2e8a2792687a73de368163537f5b2e48ad2','AIR-944'),
];
export const v77ManifestText=(root=ROOT)=>V77_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv77-reference '+v77ReferenceSha256(root)+'\n';
export const v77ManifestSha256=(root=ROOT)=>sha256(v77ManifestText(root));
export const v77ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V77_REFERENCE_FILE));
export const v77ReferenceSha256=(root=ROOT)=>sha256(v77ReferenceBytes(root));
const v77Cache=new Map();
export function loadV77Reference(root=ROOT){
 const bytes=v77ReferenceBytes(root),key=sha256(bytes);
 if(v77Cache.has(key))return v77Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v77'||data.baseVersion!==V77_BASE||data.endVersion!==V77_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V77_BASE||entry.toVersion!==V77_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V77_BASE,current);
 for(let version=V77_BASE+1;version<=V77_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v77Cache.set(key,loaded);
 return loaded;
}
export function chainReportV77(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V77_BASE||version>V77_END)return empty;
 const {at,transient:transientNames}=loadV77Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V77_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V77_END;v++)if(at.get(v).has(name)&&!at.get(V77_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
// film is a counted catalog table, the same shape as COUNTED_TABLES: one COUNT and one MAX, never a row export.
// The ceiling is pinned on the first read. Later reads reuse it, so a film inserted after that pin is outside the cohort.
// The v77 counts stay raw nonnegative safe integers. factOf's Number() would accept false, '', [] as zero and [2] as two.
function rawNonnegative(value){
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return value;
}
async function countFactV77(binding,sql){
 const rows=await rowsOf(binding,sql);
 if(rows.length!==1||!rows[0]||!Object.hasOwn(rows[0],'n'))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return rawNonnegative(rows[0].n);
}
async function cohortV77(binding,ceiling){
 const info=await rowsOf(binding,"SELECT name FROM pragma_table_info('film') ORDER BY cid");
 if(!info.length)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 const present=new Set(info.map(row=>String(row.name)));
 const presentDiscovery=DISCOVERY_COLUMNS.filter(name=>present.has(name)).length;
 const cap=Number.isInteger(ceiling)?rawNonnegative(ceiling):await countFactV77(binding,'SELECT IFNULL(MAX(rowid),0) AS n FROM film');
 const cohortCount=await countFactV77(binding,'SELECT COUNT(*) AS n FROM film WHERE rowid <= '+cap);
 const discoveryNonNull=presentDiscovery===0?null:presentDiscovery===DISCOVERY_COLUMNS.length?await countFactV77(binding,'SELECT COUNT(*) AS n FROM film WHERE rowid <= '+cap+' AND (discovered_at_ms IS NOT NULL OR discovery_source IS NOT NULL OR discovery_generation IS NOT NULL OR discovery_programme_run_id IS NOT NULL OR discovery_proof_digest IS NOT NULL)'):presentDiscovery;
 return {maxRowid:cap,cohortCount,discoveryNonNull};
}
async function windowFactsV77(binding,state,{ceiling}={}){
 const index=state.master.find(row=>row.type==='index'&&row.name==='film_discovery_order');
 const film=state.master.find(row=>row.type==='table'&&row.name==='film');
 const cohort=await cohortV77(binding,ceiling);
 return {indexSql:index&&index.sql?String(index.sql):null,filmSql:film&&film.sql?String(film.sql):null,...cohort};
}
export function preservedProblemsV77(before,after){
 const problems=[],b=before.windowFacts,a=after&&after.windowFacts;
 if(!b||!a||!Number.isInteger(b.cohortCount)||!Number.isInteger(a.cohortCount)||!Number.isInteger(b.maxRowid)||b.maxRowid!==a.maxRowid)return ['cohort_unreadable'];
 if(b.cohortCount!==a.cohortCount)problems.push('existing_rows');
 if(Number.isInteger(a.discoveryNonNull)&&a.discoveryNonNull!==0)problems.push('discovery_values');
 return problems;
}
export function inertProblemsV77(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(version>=V77_END){
  if(!facts.indexSql)problems.push('index:absent');
  if(facts.discoveryNonNull!==0)problems.push('discovery_values');
 }else if(facts.indexSql||facts.discoveryNonNull!==null)problems.push('discovery:present_early');
 return problems;
}
export function classifyV77(before,after,item){
 if(!after)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&facts&&facts.discoveryNonNull===0&&Boolean(facts.indexSql);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&!facts.indexSql&&facts.discoveryNonNull===null;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=[...preservedProblemsV77(before,after),...inertProblemsV77(after).map(name=>'inert:'+name)];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV77(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V77_BASE||version>V77_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V77_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 if(!state.windowFacts)return {decision:'state_unreadable'};
 const inert=inertProblemsV77(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(',')};
 return {decision:'apply',next:78};
}
async function readV77(binding,{root=ROOT,ceiling}={}){
 const state=await readStateV76(binding);
 state.windowFacts=await windowFactsV77(binding,state,{ceiling});
 state.chain=chainReportV77(state,{root});
 return state;
}
const imageOfV77=state=>({schemaVersion:state.schemaVersion,maxRowid:state.windowFacts?.maxRowid??null,cohortCount:state.windowFacts?.cohortCount??null});
const v77View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v77',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV77(state).length===0,problems:inertProblemsV77(state)},beforeImage:imageOfV77(state)}:null;
async function executeV77(command,{binding,ctx,params,clock,root}){
 ctx.window='v77';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV77(binding,{root});
 const digest=v77ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V77_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V77_END).sort();
  return {operation:'status',window:'v77',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v77ReferenceSha256(root),filesPinned:pins,
   files:V77_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v77View(current),
   plan:{78:{remaining:current.schemaVersion===null?null:current.schemaVersion<78?[78]:[],...decideV77(current,{through:78})}},
   unobservable:['Workflow instances','Scheduled Tasks','deployed Worker version','a live edit of a pre-existing film column'],
   externalValidity:'No producer pause. Preservation of film is the pinned rowid ceiling plus COUNT(*) at that ceiling, and COUNT of non-null discovery columns. A film inserted after the pin is outside the cohort. The chain fingerprint is the DDL proof. A concurrent edit of an existing title is not a DDL failure.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V77_MANIFEST[0];
 const verdict=decideV77(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v77',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v77View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v77View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before78:mark};}
 const fresh=await readV77(binding,{root,ceiling:current.windowFacts.maxRowid});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v77View(fresh),beforeImage:imageOfV77(current)});
 const again=decideV77(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v77View(fresh),beforeImage:imageOfV77(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV77(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v77View(fresh),beforeImage:imageOfV77(current)});
 current=fresh;
 ctx.beforeImage=imageOfV77(current);
 const statements=fileStatements;
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,verdict)=>{
  const base={file:item.file,transport,landing:verdict.landing,invariants:verdict.invariants,applied:[],state:v77View(after),beforeImage:ctx.beforeImage||null};
  if(verdict.landing==='landed'&&verdict.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v77',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v77View(after)};
  }
  if(verdict.landing==='landed'&&verdict.invariants==='failed'){ctx.track('committed');throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed',problems:verdict.problems});}
  if(verdict.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied',...(verdict.problems.length?{problems:verdict.problems}:{})});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown',reason:verdict.problems[0]==='readback_unreadable'?'readback_unreadable':'readback_mismatch',problems:verdict.problems});
 };
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV77(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV77(current,after,item));
 }
 let after=null;
 try{after=await readV77(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
 return finish(after,'ok',classifyV77(current,after,item));
}

// ---- AIR-898: one single-file window v78 -> v79 (0079, person_portrait_source). The earlier manifests above are not rewritten. ----
// PREPARED PACKAGE: merging this section authorizes nothing. `--apply` of this window needs its own owner-approved operation
// (docs/runbooks/person-portrait-source-apply.md). Additive empty table, one index and six triggers. No existing row is rewritten.
export const V78_BASE=78;
export const V78_END=79;
export const V78_TARGETS=[79];
export const V78_REFERENCE_FILE='scripts/d1-migration-window-v78-reference.json';
const PORTRAIT_OBJECTS=['person_portrait_source','person_portrait_source_by_person','person_portrait_source_marker_insert','person_portrait_source_marker_update','person_portrait_source_marker_delete','person_portrait_source_membership_insert','person_portrait_source_membership_update','person_portrait_source_immutable'];
export const V78_MANIFEST=[
 step(79,'person_portrait_source','62d53327a9a03102b7972410d19269958bcfa5db','8cf420d48cebee1bd02af85881a43fb8d7741174ea9676ccb71002042f1a8522','AIR-898'),
];
export const v78ManifestText=(root=ROOT)=>V78_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv78-reference '+v78ReferenceSha256(root)+'\n';
export const v78ManifestSha256=(root=ROOT)=>sha256(v78ManifestText(root));
export const v78ReferenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,V78_REFERENCE_FILE));
export const v78ReferenceSha256=(root=ROOT)=>sha256(v78ReferenceBytes(root));
const v78Cache=new Map();
export function loadV78Reference(root=ROOT){
 const bytes=v78ReferenceBytes(root),key=sha256(bytes);
 if(v78Cache.has(key))return v78Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v78'||data.baseVersion!==V78_BASE||data.endVersion!==V78_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V78_BASE||entry.toVersion!==V78_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V78_BASE,current);
 for(let version=V78_BASE+1;version<=V78_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v78Cache.set(key,loaded);
 return loaded;
}
export function chainReportV78(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V78_BASE||version>V78_END)return empty;
 const {at,transient:transientNames}=loadV78Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V78_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V78_END;v++)if(at.get(v).has(name)&&!at.get(V78_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function filmCeilingV78(binding,ceiling){
 const cap=Number.isInteger(ceiling)?rawNonnegative(ceiling):await countFactV77(binding,'SELECT IFNULL(MAX(rowid),0) AS n FROM film');
 const cohortCount=await countFactV77(binding,'SELECT COUNT(*) AS n FROM film WHERE rowid <= '+cap);
 return {maxRowid:cap,cohortCount};
}
async function markerFactV78(binding){
 const rows=await rowsOf(binding,'SELECT mode, cutover, generation FROM film_person_authority WHERE id = 1');
 if(rows.length!==1)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 const row=rows[0];
 const generation=rawNonnegative(row.generation);
 if(typeof row.mode!=='string'||typeof row.cutover!=='string'||!row.mode||!row.cutover)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return {mode:row.mode,cutover:row.cutover,generation};
}
async function windowFactsV78(binding,state,{ceiling}={}){
 const cohort=await filmCeilingV78(binding,ceiling);
 const present=PORTRAIT_OBJECTS.filter(name=>state.master.some(row=>row.name===name&&row.sql));
 const table=state.master.find(row=>row.type==='table'&&row.name==='person_portrait_source');
 const portraitRows=table&&table.sql?await countFactV77(binding,'SELECT COUNT(*) AS n FROM person_portrait_source'):null;
 const marker=await markerFactV78(binding);
 const personScopeActive=await countFactV77(binding,"SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope = 'person' AND (activated = 1 OR enabled = 1)");
 return {tableSql:table&&table.sql?String(table.sql):null,objectCount:present.length,portraitRows,marker,personScopeActive,...cohort};
}
export function preservedProblemsV78(before,after){
 const problems=[],b=before.windowFacts,a=after&&after.windowFacts;
 if(!b||!a||!Number.isInteger(b.cohortCount)||!Number.isInteger(a.cohortCount)||!Number.isInteger(b.maxRowid)||b.maxRowid!==a.maxRowid)return ['cohort_unreadable'];
 if(!b.marker||!a.marker)return ['marker_unreadable'];
 if(b.cohortCount!==a.cohortCount)problems.push('existing_rows');
 if(b.marker.mode!==a.marker.mode||b.marker.cutover!==a.marker.cutover||b.marker.generation!==a.marker.generation)problems.push('marker_drift');
 if(b.personScopeActive!==a.personScopeActive)problems.push('person_scope');
 if(Number.isInteger(a.portraitRows)&&a.portraitRows!==0)problems.push('portrait_rows');
 if(Number.isInteger(b.portraitRows)&&b.portraitRows!==a.portraitRows)problems.push('portrait_rows');
 return problems;
}
export function inertProblemsV78(state){
 const problems=[],facts=state.windowFacts,version=state.schemaVersion;
 if(!facts)return ['facts_unreadable'];
 if(facts.personScopeActive!==0)problems.push('person_scope_active');
 if(version>=V78_END){
  if(!facts.tableSql||facts.objectCount!==PORTRAIT_OBJECTS.length)problems.push('portrait:absent');
  if(facts.portraitRows!==0)problems.push('portrait_rows');
 }else if(facts.tableSql||facts.objectCount||facts.portraitRows!==null)problems.push('portrait:present_early');
 return problems;
}
export function classifyV78(before,after,item){
 if(!after)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&facts&&facts.portraitRows===0&&facts.objectCount===PORTRAIT_OBJECTS.length;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&!facts.tableSql&&facts.portraitRows===null&&facts.objectCount===0;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=[...preservedProblemsV78(before,after),...inertProblemsV78(after).map(name=>'inert:'+name)];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV78(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V78_BASE||version>V78_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified',...(state.chain?.knownAlternateUnapproved?.length?{detail:'alternate_decision_missing'}:{})};
 if(!V78_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 if(!state.windowFacts)return {decision:'state_unreadable'};
 const inert=inertProblemsV78(state);
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(',')};
 return {decision:'apply',next:79};
}
async function readV78(binding,{root=ROOT,ceiling}={}){
 const state=await readStateV76(binding);
 state.windowFacts=await windowFactsV78(binding,state,{ceiling});
 state.chain=chainReportV78(state,{root});
 return state;
}
const imageOfV78=state=>({schemaVersion:state.schemaVersion,maxRowid:state.windowFacts?.maxRowid??null,cohortCount:state.windowFacts?.cohortCount??null,portraitRows:state.windowFacts?.portraitRows??null,marker:state.windowFacts?.marker??null,personScopeActive:state.windowFacts?.personScopeActive??null});
const v78View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v78',chain:state.chain,facts:state.windowFacts,inert:{ok:inertProblemsV78(state).length===0,problems:inertProblemsV78(state)},beforeImage:imageOfV78(state)}:null;
async function executeV78(command,{binding,ctx,params,clock,root}){
 ctx.window='v78';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV78(binding,{root});
 const digest=v78ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V78_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V78_END).sort();
  return {operation:'status',window:'v78',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v78ReferenceSha256(root),filesPinned:pins,
   files:V78_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v78View(current),
   plan:{79:{remaining:current.schemaVersion===null?null:current.schemaVersion<79?[79]:[],...decideV78(current,{through:79})}},
   unobservable:['Workflow instances','Scheduled Tasks','deployed Worker version','a live edit of a pre-existing film column'],
   externalValidity:'No producer pause and no discovery-column scan. Film preservation is the pinned rowid ceiling plus COUNT(*) at that ceiling. The Film/Person marker is the one authority row, and an active person scope is the count of catalog_enrichment_scope rows with scope person and activated or enabled. Portrait rows inside the new table must stay zero. A film inserted after the pin is outside the cohort. The chain fingerprint is the DDL proof. rows_written is the operator write accounting or unknown.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V78_MANIFEST[0];
 const verdict=decideV78(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v78',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v78View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v78View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before79:mark};}
 const fresh=await readV78(binding,{root,ceiling:current.windowFacts.maxRowid});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v78View(fresh),beforeImage:imageOfV78(current)});
 const again=decideV78(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v78View(fresh),beforeImage:imageOfV78(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV78(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v78View(fresh),beforeImage:imageOfV78(current)});
 current=fresh;
 ctx.beforeImage=imageOfV78(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,verdict)=>{
  const base={file:item.file,transport,landing:verdict.landing,invariants:verdict.invariants,applied:[],state:v78View(after),beforeImage:ctx.beforeImage||null};
  if(verdict.landing==='landed'&&verdict.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v78',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v78View(after)};
  }
  if(verdict.landing==='landed'&&verdict.invariants==='failed'){ctx.track('committed');throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed',problems:verdict.problems});}
  if(verdict.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied',...(verdict.problems.length?{problems:verdict.problems}:{})});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown',reason:verdict.problems[0]==='readback_unreadable'?'readback_unreadable':'readback_mismatch',problems:verdict.problems});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV78(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV78(current,after,item));
 }
 let after=null;
 try{after=await readV78(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
 return finish(after,'ok',classifyV78(current,after,item));
}

// ---- AIR-764: one-file window v79 -> v80 (0080 film_person_credit_record_by_rank). Same operator, not a second one.
// Readback is the exact index definition, the four-seek plan, the credit count and the authority marker. A credit-count change is unexplained, not proof of a legal write.
export const V79_BASE=79;
export const V79_END=80;
export const V79_TARGETS=[80];
export const V79_REFERENCE_FILE='scripts/d1-migration-window-v79-reference.json';
export const V79_MANIFEST=[
 step(80,'film_person_credit_record_rank','1e8f25882e5790cc8b27b90633ff9992a6b7b2fe','5587a313c0358d83e649f58a724db09793dd732830194fef2c2ac1f8cdfc0c6a','AIR-764'),
];
const RANK_INDEX='film_person_credit_record_by_rank';
const RANK_INDEX_SQL="CREATE INDEX film_person_credit_record_by_rank ON film_person_credit_record (film_id, role, (CASE WHEN source='legacy' THEN 0 ELSE 1 END), source_ordinal, record_id, source)";
export const v79ManifestText=(root=ROOT)=>V79_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv79-reference '+sha256(fs.readFileSync(path.join(root,V79_REFERENCE_FILE)))+'\n';
export const v79ManifestSha256=(root=ROOT)=>sha256(v79ManifestText(root));
const v79Cache=new Map();
export function loadV79Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V79_REFERENCE_FILE)),key=sha256(bytes);
 if(v79Cache.has(key))return v79Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v79'||data.baseVersion!==V79_BASE||data.endVersion!==V79_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V79_BASE||entry.toVersion!==V79_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V79_BASE,current);
 for(let version=V79_BASE+1;version<=V79_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v79Cache.set(key,loaded);
 return loaded;
}
export function chainReportV79(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V79_BASE||version>V79_END)return empty;
 const {at,transient:transientNames}=loadV79Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V79_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V79_END;v++)if(at.get(v).has(name)&&!at.get(V79_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const RANK_PLAN_SQL='EXPLAIN QUERY PLAN '+CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?',"SELECT 'film:tmdb:1',11,'film:tmdb:1',11");
function rankPlanFact(rows){
 const plans=rows.map(row=>String(row.detail||'')).filter(Boolean);
 const seeks=plans.filter(detail=>/SEARCH film_person_credit_record USING (COVERING )?INDEX film_person_credit_record_by_rank \(film_id=\? AND role=\? AND/.test(detail));
 return {kind:'credit_selection_sql',seeks:seeks.length,plans};
}
async function windowFactsV79(binding,state,{ceiling}={}){
 const cohort=await filmCeilingV78(binding,ceiling);
 const creditCount=await countFactV77(binding,'SELECT COUNT(*) AS n FROM film_person_credit_record');
 const index=state.master.find(row=>row.name===RANK_INDEX&&row.sql);
 const plan=rankPlanFact(await rowsOf(binding,RANK_PLAN_SQL));
 const marker=await markerFactV78(binding);
 return {indexSql:index&&index.sql?String(index.sql):null,creditCount,queryPlan:plan,marker,...cohort};
}
function preservedProblemsV79(before,after){
 const problems=[],b=before.windowFacts,a=after&&after.windowFacts;
 if(!b||!a||!Number.isInteger(b.cohortCount)||!Number.isInteger(a.cohortCount)||!Number.isInteger(b.maxRowid)||b.maxRowid!==a.maxRowid)return ['cohort_unreadable'];
 if(!b.marker||!a.marker)return ['marker_unreadable'];
 if(!Number.isInteger(b.creditCount)||!Number.isInteger(a.creditCount))return ['credit_count_unreadable'];
 if(b.cohortCount!==a.cohortCount)problems.push('existing_rows');
 if(b.marker.mode!==a.marker.mode||b.marker.cutover!==a.marker.cutover||b.marker.generation!==a.marker.generation)problems.push('marker_drift');
 if(b.creditCount!==a.creditCount)problems.push('credit_count_unexplained');
 return problems;
}
export function classifyV79(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const indexOk=facts&&squash(facts.indexSql)===squash(RANK_INDEX_SQL)&&facts.queryPlan&&facts.queryPlan.seeks===4;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&indexOk;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&!facts.indexSql;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=preservedProblemsV79(before,after);
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV79(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V79_BASE||version>V79_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V79_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 if(!state.windowFacts)return {decision:'state_unreadable'};
 return {decision:'apply',next:80};
}
export async function readV79(binding,{root=ROOT,ceiling}={}){
 const state=await readStateV76(binding);
 state.windowFacts=await windowFactsV79(binding,state,{ceiling});
 state.chain=chainReportV79(state,{root});
 return state;
}
const imageOfV79=state=>({schemaVersion:state.schemaVersion,maxRowid:state.windowFacts?.maxRowid??null,cohortCount:state.windowFacts?.cohortCount??null,creditCount:state.windowFacts?.creditCount??null,marker:state.windowFacts?.marker??null,indexSql:state.windowFacts?.indexSql??null});
const v79View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v79',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV79(state)}:null;
export const v79ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V79_REFERENCE_FILE)));
export async function executeV79(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v79';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV79(binding,{root});
 const digest=v79ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V79_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V79_END).sort();
  return {operation:'status',window:'v79',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v79ReferenceSha256(root),filesPinned:pins,
   files:V79_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v79View(current),
   plan:{80:{remaining:current.schemaVersion===null?null:current.schemaVersion<80?[80]:[],...decideV79(current,{through:80})}},
   externalValidity:'The plan witness is EXPLAIN QUERY PLAN of CREDIT_SELECTION_SQL with its four parameters inlined, not a separate probe. A credit-count difference with version 80 and the exact index is committed and not accepted: it is unexplained, not proof of a legal write, and it is not retried. A marker or pinned-cohort change is the same committed-unaccepted stop. An unreadable landing stays unknown. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V79_MANIFEST[0];
 const verdict=decideV79(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v79',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v79View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v79View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before80:mark};}
 const fresh=await readV79(binding,{root,ceiling:current.windowFacts.maxRowid});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v79View(fresh),beforeImage:imageOfV79(current)});
 const again=decideV79(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v79View(fresh),beforeImage:imageOfV79(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV79(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v79View(fresh),beforeImage:imageOfV79(current)});
 current=fresh;
 ctx.beforeImage=imageOfV79(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v79View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v79',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],after:v79View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   const reason=outcome.problems.length===1&&outcome.problems[0]==='credit_count_unexplained'?'credit_count_unexplained':'landed_invariant_failed';
   throw new OperatorStop(reason,3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV79(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV79(current,after,item));
 }
 let after=null;
 try{after=await readV79(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
 return finish(after,'ok',classifyV79(current,after,item));
}


// ---- AIR-946: one-file window v80 -> v81 (0081 published_epg_stage_live_claim). Same operator, not a second one.
// Readback is the exact index definition, the MAX plan, the stage count and the authority marker. A stage-count change is unexplained, not proof of a legal write.
export const V80_BASE=80;
export const V80_END=81;
export const V80_TARGETS=[81];
export const V80_REFERENCE_FILE='scripts/d1-migration-window-v80-reference.json';
export const V80_MANIFEST=[
 step(81,'published_epg_stage_live_claim','87bf1ed55e3cb3d64ecc01cddaddb9148e1e8935','4bddab9e1e50f2f7235f9aa608f86222758be90de3c1bcf2c4fea9ae4e59f276','AIR-946'),
];
const LIVE_INDEX='published_epg_stage_live_claim';
const LIVE_INDEX_SQL="CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL";
export const v80ManifestText=(root=ROOT)=>V80_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv80-reference '+sha256(fs.readFileSync(path.join(root,V80_REFERENCE_FILE)))+'\n';
export const v80ManifestSha256=(root=ROOT)=>sha256(v80ManifestText(root));
const v80Cache=new Map();
export function loadV80Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V80_REFERENCE_FILE)),key=sha256(bytes);
 if(v80Cache.has(key))return v80Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v80'||data.baseVersion!==V80_BASE||data.endVersion!==V80_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V80_BASE||entry.toVersion!==V80_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V80_BASE,current);
 for(let version=V80_BASE+1;version<=V80_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v80Cache.set(key,loaded);
 return loaded;
}
export function chainReportV80(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V80_BASE||version>V80_END)return empty;
 const {at,transient:transientNames}=loadV80Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V80_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V80_END;v++)if(at.get(v).has(name)&&!at.get(V80_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const CLAIM_PLAN_SQL="EXPLAIN QUERY PLAN SELECT MAX(claim_expires_at) AS expiresAt FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>0";
const CLAIM_SEEK=/SEARCH published_epg_stage USING (COVERING )?INDEX published_epg_stage_live_claim \(claim_expires_at>/;
function claimPlanFact(rows){
 const plans=rows.map(row=>String(row.detail||'')).filter(Boolean);
 const seeks=plans.filter(detail=>CLAIM_SEEK.test(detail));
 return {kind:'epg_publication_window',seeks:seeks.length,plans};
}
async function acceptanceProbe(read){
 try{return {ok:true,value:await read()};}
 catch{return {ok:false};}
}
async function windowFactsV80(binding,state,{ceiling}={}){
 const cohort=await acceptanceProbe(()=>filmCeilingV78(binding,ceiling));
 const counted=await acceptanceProbe(()=>countFactV77(binding,'SELECT COUNT(*) AS n FROM published_epg_stage'));
 const index=state.master.find(row=>row.name===LIVE_INDEX&&row.sql);
 const planned=await acceptanceProbe(()=>rowsOf(binding,CLAIM_PLAN_SQL));
 const marked=await acceptanceProbe(()=>markerFactV78(binding));
 return {indexSql:index&&index.sql?String(index.sql):null,
  stageCount:counted.ok?counted.value:null,stageCountReadable:counted.ok,
  queryPlan:planned.ok?claimPlanFact(planned.value):{kind:'epg_publication_window',seeks:0,plans:[],error:'plan_unreadable'},planReadable:planned.ok,
  marker:marked.ok?marked.value:null,markerReadable:marked.ok,
  cohortCount:cohort.ok?cohort.value.cohortCount:null,maxRowid:cohort.ok?cohort.value.maxRowid:null,cohortReadable:cohort.ok};
}
function preservedProblemsV80(before,after){
 const problems=[],b=before.windowFacts,a=after&&after.windowFacts;
 if(!b||!a||!Number.isInteger(b.cohortCount)||!Number.isInteger(a.cohortCount)||!Number.isInteger(b.maxRowid)||b.maxRowid!==a.maxRowid)return ['cohort_unreadable'];
 if(!b.markerReadable||!a.markerReadable||!b.marker||!a.marker)return ['marker_unreadable'];
 if(!b.stageCountReadable||!a.stageCountReadable||!Number.isInteger(b.stageCount)||!Number.isInteger(a.stageCount))return ['stage_count_unreadable'];
 if(!b.cohortReadable||!a.cohortReadable)return ['cohort_unreadable'];
 if(b.cohortCount!==a.cohortCount)problems.push('existing_rows');
 if(b.marker.mode!==a.marker.mode||b.marker.cutover!==a.marker.cutover||b.marker.generation!==a.marker.generation)problems.push('marker_drift');
 if(b.stageCount!==a.stageCount)problems.push('stage_count_unexplained');
 return problems;
}
export function classifyV80(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_unreadable']};
 const facts=after.windowFacts;
 const indexOk=facts&&squash(facts.indexSql)===squash(LIVE_INDEX_SQL);
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&indexOk;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&facts&&!facts.indexSql;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV80(before,after):[];
 const plan=facts&&facts.queryPlan;
 const planOk=plan&&plan.error!=='plan_unreadable'&&plan.seeks===1&&(plan.plans||[]).some(detail=>CLAIM_SEEK.test(detail));
 if(landed&&plan&&plan.error==='plan_unreadable')problems.push('query_plan_unreadable');
 else if(landed&&!planOk)problems.push('query_plan_unexpected');
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV80(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V80_BASE||version>V80_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V80_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.planReadable===false||facts.stageCountReadable===false||facts.markerReadable===false||facts.cohortReadable===false)return {decision:'state_unreadable'};
 return {decision:'apply',next:81};
}
export async function readV80(binding,{root=ROOT,ceiling}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV80(state,{root});
 state.windowFacts=await windowFactsV80(binding,state,{ceiling});
 return state;
}
const imageOfV80=state=>({schemaVersion:state.schemaVersion,maxRowid:state.windowFacts?.maxRowid??null,cohortCount:state.windowFacts?.cohortCount??null,stageCount:state.windowFacts?.stageCount??null,marker:state.windowFacts?.marker??null,indexSql:state.windowFacts?.indexSql??null});
const v80View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v80',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV80(state)}:null;
export const v80ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V80_REFERENCE_FILE)));
export async function executeV80(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v80';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV80(binding,{root});
 const digest=v80ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V80_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V80_END).sort();
  return {operation:'status',window:'v80',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v80ReferenceSha256(root),filesPinned:pins,
   files:V80_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v80View(current),
   plan:{81:{remaining:current.schemaVersion===null?null:current.schemaVersion<81?[81]:[],...decideV80(current,{through:81})}},
   externalValidity:'The plan witness is EXPLAIN QUERY PLAN of the publication-window MAX, including a covering index. Structural landing is version 81, one contract row, a verified chain and the exact index. A missing or unexpected seek, a stage-count difference, or a marker or pinned-cohort change is committed and not accepted. It is not retried. An unreadable or partial structural landing stays unknown. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V80_MANIFEST[0];
 const verdict=decideV80(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v80',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v80View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v80View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before81:mark};}
 const fresh=await readV80(binding,{root,ceiling:current.windowFacts.maxRowid});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v80View(fresh),beforeImage:imageOfV80(current)});
 const again=decideV80(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v80View(fresh),beforeImage:imageOfV80(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV80(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v80View(fresh),beforeImage:imageOfV80(current)});
 current=fresh;
 ctx.beforeImage=imageOfV80(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v80View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v80',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v80View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   const reason=outcome.problems.length===1&&outcome.problems[0]==='stage_count_unexplained'?'stage_count_unexplained':'landed_invariant_failed';
   throw new OperatorStop(reason,3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV80(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV80(current,after,item));
 }
 let after=null;
 try{after=await readV80(binding,{root,ceiling:current.windowFacts.maxRowid});}catch{after=null;}
 return finish(after,'ok',classifyV80(current,after,item));
}


// ---- AIR-720 E1.2: one-file window v81 -> v82 (0082 event_write_admission, number assigned by the Product Owner on 16 Dec 2026). Same operator, not a second one.
// Readback is the exact index definition, the MAX plan, the stage count and the authority marker. A stage-count change is unexplained, not proof of a legal write.
export const V81_BASE=81;
export const V81_END=82;
export const V81_TARGETS=[82];
export const V81_REFERENCE_FILE='scripts/d1-migration-window-v81-reference.json';
export const V81_MANIFEST=[
 step(82,'event_write_admission','dfd1d71b85a5fe6fd6bd15338c5c06816e930521','7176d0224defc1ccde9d43b66509c76652cd98528efb5b5f6776469b6596efe1','AIR-720'),
];
export const v81ManifestText=(root=ROOT)=>V81_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv81-reference '+sha256(fs.readFileSync(path.join(root,V81_REFERENCE_FILE)))+'\n';
export const v81ManifestSha256=(root=ROOT)=>sha256(v81ManifestText(root));
const v81Cache=new Map();
export function loadV81Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V81_REFERENCE_FILE)),key=sha256(bytes);
 if(v81Cache.has(key))return v81Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v81'||data.baseVersion!==V81_BASE||data.endVersion!==V81_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V81_BASE||entry.toVersion!==V81_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V81_BASE,current);
 for(let version=V81_BASE+1;version<=V81_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v81Cache.set(key,loaded);
 return loaded;
}
export function chainReportV81(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V81_BASE||version>V81_END)return empty;
 const {at,transient:transientNames}=loadV81Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V81_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V81_END;v++)if(at.get(v).has(name)&&!at.get(V81_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const ADMISSION_OBJECTS=['event_write_admission','event_write_inflight','event_write_admission_keep','event_write_admission_no_second'];
async function admissionFact(binding,state){
 const present=ADMISSION_OBJECTS.filter(name=>state.master.some(row=>row.name===name&&row.sql));
 if(!present.length)return {installed:false,objects:[],admission:null,inflight:null};
 const rows=await rowsOf(binding,'SELECT id, closed, changed_at, reason FROM event_write_admission');
 const count=await countFactV77(binding,'SELECT COUNT(*) AS n FROM event_write_inflight');
 const row=rows.length===1?rows[0]:null;
 return {installed:present.length===ADMISSION_OBJECTS.length,objects:present.sort(),
  admission:row?{id:rawNonnegative(row.id),closed:rawNonnegative(row.closed),changedAt:typeof row.changed_at==='string'?row.changed_at:null,reason:row.reason===null?null:typeof row.reason==='string'?row.reason:undefined}:{rows:rows.length},inflight:count};
}
async function eventMarkerFactV81(binding){
 const rows=await rowsOf(binding,'SELECT mode, generation, switched_at FROM event_authority WHERE id = 1');
 if(rows.length!==1)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 const row=rows[0];
 if(typeof row.mode!=='string'||!row.mode)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return {mode:row.mode,generation:rawNonnegative(row.generation),switchedAt:row.switched_at===null?null:String(row.switched_at)};
}
// Readback of v81: the exact objects (chain), the admission row, the empty registry, the unchanged event_authority marker and the unchanged Event row counts. A count change is unexplained, not proof of a legal write.
async function windowFactsV81(binding,state){
 const records=await acceptanceProbe(()=>countFactV77(binding,'SELECT COUNT(*) AS n FROM event_record'));
 const stages=await acceptanceProbe(()=>countFactV77(binding,'SELECT COUNT(*) AS n FROM event_stage'));
 const marked=await acceptanceProbe(()=>eventMarkerFactV81(binding));
 const carrier=await acceptanceProbe(()=>admissionFact(binding,state));
 return {carrier:carrier.ok?carrier.value:null,carrierReadable:carrier.ok,
  eventRecordCount:records.ok?records.value:null,eventRecordReadable:records.ok,
  eventStageCount:stages.ok?stages.value:null,eventStageReadable:stages.ok,
  marker:marked.ok?marked.value:null,markerReadable:marked.ok};
}
function preservedProblemsV81(before,after){
 const problems=[],b=before.windowFacts,a=after&&after.windowFacts;
 if(!b||!a||!b.markerReadable||!a.markerReadable||!b.marker||!a.marker)return ['marker_unreadable'];
 if(!b.eventRecordReadable||!a.eventRecordReadable||!Number.isInteger(b.eventRecordCount)||!Number.isInteger(a.eventRecordCount))return ['event_count_unreadable'];
 if(!b.eventStageReadable||!a.eventStageReadable||!Number.isInteger(b.eventStageCount)||!Number.isInteger(a.eventStageCount))return ['event_count_unreadable'];
 if(b.eventRecordCount!==a.eventRecordCount||b.eventStageCount!==a.eventStageCount)problems.push('event_rows_changed');
 if(b.marker.mode!==a.marker.mode||b.marker.generation!==a.marker.generation||b.marker.switchedAt!==a.marker.switchedAt)problems.push('marker_drift');
 return problems;
}
// Structural landing (exact v82, one contract row, the verified chain that fixes all four objects) is separate from the post-commit data of the carrier. A normal legacy registration may land between the batch and the readback (src/event-authority.js withLegacyEventWrite), so a nonempty registry or any other admission fact that differs from the initial one is a KNOWN landing that is not accepted, with the specific problem and no repeat; only a schema landing that is not positively observed stays unknown.
function carrierProblemsV81(carrier,readable){
 if(!readable||!carrier||!carrier.installed)return ['carrier_unreadable'];
 const row=carrier.admission,problems=[];
 if(!row||row.rows!==undefined||row.id!==1)problems.push('admission_unreadable');
 else{
  if(row.closed!==0)problems.push('admission_not_open');
  if(row.reason!=='initial'||row.changedAt!=='1970-01-01T00:00:00.000Z')problems.push('admission_not_initial');
 }
 if(!Number.isInteger(carrier.inflight))problems.push('registry_unreadable');
 else if(carrier.inflight!==0)problems.push('registry_nonempty');
 return problems;
}
export function classifyV81(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,carrier=facts&&facts.carrier;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&carrier&&carrier.objects.length===0;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?[...carrierProblemsV81(carrier,facts&&facts.carrierReadable),...preservedProblemsV81(before,after)]:[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV81(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V81_BASE||version>V81_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V81_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.carrierReadable===false||facts.markerReadable===false||facts.eventRecordReadable===false||facts.eventStageReadable===false)return {decision:'state_unreadable'};
 if(facts.carrier&&facts.carrier.objects.length)return {decision:'partial_schema'};
 return {decision:'apply',next:82};
}
export async function readV81(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV81(state,{root});
 state.windowFacts=await windowFactsV81(binding,state);
 return state;
}
const imageOfV81=state=>({schemaVersion:state.schemaVersion,eventRecordCount:state.windowFacts?.eventRecordCount??null,eventStageCount:state.windowFacts?.eventStageCount??null,marker:state.windowFacts?.marker??null,carrier:state.windowFacts?.carrier??null});
const v81View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v81',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV81(state)}:null;
export const v81ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V81_REFERENCE_FILE)));
export async function executeV81(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v81';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV81(binding,{root});
 const digest=v81ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V81_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V81_END).sort();
  return {operation:'status',window:'v81',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v81ReferenceSha256(root),filesPinned:pins,
   files:V81_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v81View(current),
   plan:{82:{remaining:current.schemaVersion===null?null:current.schemaVersion<82?[82]:[],...decideV81(current,{through:82})}},
   externalValidity:'Structural landing is exactly version 82, one contract row and a verified chain (both tables and both triggers match the reference). Carrier acceptance is separate: one admission row id 1 with closed 0, reason initial and changed_at 1970-01-01T00:00:00.000Z, and an empty registry. A nonempty registry (a normal in-flight legacy registration), a non-initial or unreadable admission row, a change of the event_authority marker or of the event_record or event_stage row count is a known landing that is committed and not accepted, with the specific problem, and is never retried, released, closed or reapplied. Only a schema landing that is not positively observed stays unknown. The carrier install time is the operator readback time, recorded by the owner as control timestamp of H-2 leg 3. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V81_MANIFEST[0];
 const verdict=decideV81(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v81',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v81View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v81View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before82:mark};}
 const fresh=await readV81(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v81View(fresh),beforeImage:imageOfV81(current)});
 const again=decideV81(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v81View(fresh),beforeImage:imageOfV81(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV81(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v81View(fresh),beforeImage:imageOfV81(current)});
 current=fresh;
 ctx.beforeImage=imageOfV81(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v81View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v81',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v81View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   const reason='landed_invariant_failed';
   throw new OperatorStop(reason,3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV81(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV81(current,after,item));
 }
 let after=null;
 try{after=await readV81(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV81(current,after,item));
}


// ---- AIR-951: one-file window v82 -> v83 (0083 upstream_cooldown_resource_class, number assigned by the Product Owner on 16 Dec 2026). Same operator, not a second one.
// Readback is the exact chain objects (the widened table and both triggers), the unchanged cooldown rows and the unchanged coordination mode and revision; the isolation switch must read off.
export const V82_BASE=82;
export const V82_END=83;
export const V82_TARGETS=[83];
export const V82_REFERENCE_FILE='scripts/d1-migration-window-v82-reference.json';
export const V82_MANIFEST=[
 step(83,'upstream_cooldown_resource_class','05b7742ce02e4b08f9daf4865c1f67adcf41ecb1','7c3f032b1201f753bc8d083542c79d0768c85272b63d84e8e0dd9224dbfc99a5','AIR-951'),
];
export const v82ManifestText=(root=ROOT)=>V82_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv82-reference '+sha256(fs.readFileSync(path.join(root,V82_REFERENCE_FILE)))+'\n';
export const v82ManifestSha256=(root=ROOT)=>sha256(v82ManifestText(root));
const v82Cache=new Map();
export function loadV82Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V82_REFERENCE_FILE)),key=sha256(bytes);
 if(v82Cache.has(key))return v82Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v82'||data.baseVersion!==V82_BASE||data.endVersion!==V82_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V82_BASE||entry.toVersion!==V82_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V82_BASE,current);
 for(let version=V82_BASE+1;version<=V82_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v82Cache.set(key,loaded);
 return loaded;
}
export function chainReportV82(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V82_BASE||version>V82_END)return empty;
 const {at,transient:transientNames}=loadV82Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V82_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V82_END;v++)if(at.get(v).has(name)&&!at.get(V82_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const RESOURCE_CLASS_SCOPES=['letterboxd:diary','letterboxd:watchlist'];
const cooldownText=value=>value===null?null:typeof value==='string'?value:undefined;
// The cooldown table is bounded by its scope CHECK (at most the legal scopes), so the whole table is the before-image.
async function cooldownRowsV82(binding){
 const rows=await rowsOf(binding,'SELECT scope, until_at, reason, retry_after_s, set_by, updated_at FROM upstream_cooldown ORDER BY scope');
 if(rows.length>5)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return rows.map(row=>({scope:typeof row.scope==='string'?row.scope:undefined,untilAt:rawNonnegative(row.until_at),reason:cooldownText(row.reason),retryAfterS:row.retry_after_s===null?null:rawNonnegative(row.retry_after_s),setBy:cooldownText(row.set_by),updatedAt:rawNonnegative(row.updated_at)}));
}
async function carrierFactV82(binding,state){
 const sqlOf=name=>{const row=state.master.find(r=>r.name===name&&r.sql);return row?String(row.sql):null;};
 const table=sqlOf('upstream_cooldown'),control=sqlOf('upstream_coordination');
 const widened=table!==null&&RESOURCE_CLASS_SCOPES.every(scope=>table.includes("'"+scope+"'"));
 const hasColumn=control!==null&&/resource_isolation/.test(control);
 const cooldown=await cooldownRowsV82(binding);
 const rows=await rowsOf(binding,'SELECT id, mode, revision, updated_at'+(hasColumn?', resource_isolation':'')+' FROM upstream_coordination');
 const row=rows.length===1?rows[0]:null;
 const coordination=row?{id:rawNonnegative(row.id),mode:typeof row.mode==='string'?row.mode:undefined,revision:rawNonnegative(row.revision),updatedAt:rawNonnegative(row.updated_at),isolation:hasColumn?(typeof row.resource_isolation==='string'?row.resource_isolation:undefined):null}:{rows:rows.length};
 return {widened,hasColumn,coordination,cooldown,classRows:cooldown.filter(item=>RESOURCE_CLASS_SCOPES.includes(item.scope)).length};
}
// Readback of v82: the exact objects (chain), the cooldown rows and the coordination row. An unexplained change is a problem, not proof of a legal write.
async function windowFactsV82(binding,state){
 const carrier=await acceptanceProbe(()=>carrierFactV82(binding,state));
 return {carrier:carrier.ok?carrier.value:null,carrierReadable:carrier.ok};
}
// Every legacy scope row survives. The real writer (src/upstream-cooldown.js UPSERT_TAIL) keeps the longer deadline and its provenance and advances updated_at = MAX(updated_at, incoming) even for an equal or shorter incoming deadline. So: until_at never lower; at an equal until_at reason, retry_after_s and set_by are identical while updated_at may advance; updated_at never regresses; a higher until_at is a legal extension.
function preservedProblemsV82(before,after){
 const b=before.windowFacts&&before.windowFacts.carrier,a=after&&after.windowFacts&&after.windowFacts.carrier;
 if(!b||!a)return ['carrier_unreadable'];
 const problems=[];
 for(const old of b.cooldown){
  const now=a.cooldown.find(item=>item.scope===old.scope);
  if(!now){problems.push('cooldown_row_lost');continue;}
  if([now.scope,now.untilAt,now.reason,now.setBy,now.updatedAt,old.untilAt,old.reason,old.setBy,old.updatedAt].some(value=>value===undefined||value===null)||now.retryAfterS===undefined||old.retryAfterS===undefined){problems.push('cooldown_malformed');continue;}
  if(now.untilAt<old.untilAt)problems.push('cooldown_shortened');
  else if(now.untilAt===old.untilAt&&(now.reason!==old.reason||now.retryAfterS!==old.retryAfterS||now.setBy!==old.setBy))problems.push('cooldown_provenance_changed');
  if(now.updatedAt<old.updatedAt)problems.push('cooldown_timestamp_regressed');
 }
 if(b.coordination.rows!==undefined||a.coordination.rows!==undefined||b.coordination.mode!==a.coordination.mode||b.coordination.revision!==a.coordination.revision)problems.push('coordination_drift');
 return [...new Set(problems)];
}
// Structural landing (exact v83, one contract row, the verified chain that fixes both tables and both triggers) is separate from the carrier facts. A widened table without the switch column, a switch that is not off or any class row is a KNOWN landing that is not accepted, with the specific problem and no repeat; only a schema landing that is not positively observed stays unknown.
function carrierProblemsV82(carrier,readable){
 if(!readable||!carrier)return ['carrier_unreadable'];
 const problems=[];
 if(!carrier.widened)problems.push('table_not_widened');
 if(!carrier.hasColumn)problems.push('isolation_column_missing');
 else if(carrier.coordination.rows!==undefined||carrier.coordination.isolation!=='off')problems.push('isolation_not_off');
 if(carrier.classRows!==0)problems.push('class_rows_present');
 return problems;
}
export function classifyV82(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,carrier=facts&&facts.carrier;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&carrier&&!carrier.widened&&!carrier.hasColumn;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?[...carrierProblemsV82(carrier,facts&&facts.carrierReadable),...preservedProblemsV82(before,after)]:[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV82(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V82_BASE||version>V82_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V82_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||!facts.carrierReadable||!facts.carrier)return {decision:'state_unreadable'};
 if(facts.carrier.widened||facts.carrier.hasColumn)return {decision:'partial_schema'};
 return {decision:'apply',next:83};
}
export async function readV82(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV82(state,{root});
 state.windowFacts=await windowFactsV82(binding,state);
 return state;
}
const imageOfV82=state=>({schemaVersion:state.schemaVersion,carrier:state.windowFacts?.carrier??null});
const v82View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v82',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV82(state)}:null;
export const v82ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V82_REFERENCE_FILE)));
export async function executeV82(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v82';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV82(binding,{root});
 const digest=v82ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V82_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V82_END).sort();
  return {operation:'status',window:'v82',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v82ReferenceSha256(root),filesPinned:pins,
   files:V82_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v82View(current),
   plan:{83:{remaining:current.schemaVersion===null?null:current.schemaVersion<83?[83]:[],...decideV82(current,{through:83})}},
   externalValidity:'Structural landing is exactly version 83, one contract row and a verified chain (the widened upstream_cooldown table, both triggers and upstream_coordination match the reference). Carrier acceptance is separate: every legacy scope row is kept (until_at not lower, identical provenance when equal), the coordination mode and revision are unchanged, resource_isolation exists and reads off, and no class row exists. Any other readback is a known landing that is committed and not accepted, with the specific problem, and is never retried, reapplied or compensated by the operator. Only a schema landing that is not positively observed stays unknown. The apply is one atomic batch; the isolation switch stays off and activation is a separate owner decision. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V82_MANIFEST[0];
 const verdict=decideV82(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v82',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v82View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v82View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before83:mark};}
 const fresh=await readV82(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v82View(fresh),beforeImage:imageOfV82(current)});
 const again=decideV82(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v82View(fresh),beforeImage:imageOfV82(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV82(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v82View(fresh),beforeImage:imageOfV82(current)});
 current=fresh;
 ctx.beforeImage=imageOfV82(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v82View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v82',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v82View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   const reason='landed_invariant_failed';
   throw new OperatorStop(reason,3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV82(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV82(current,after,item));
 }
 let after=null;
 try{after=await readV82(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV82(current,after,item));
}


// ---- AIR-926: three-file window v83 -> v86 (0084 witness, 0085 decision history, 0086 recovery rebuild). Same operator, not a second one.
// Each file is one atomic batch. Apply order is 0084, then 0085, then 0086. Assignment is not an apply GO.
export const V83_BASE=83;
export const V83_END=86;
export const V83_TARGETS=[84,85,86];
export const V83_REFERENCE_FILE='scripts/d1-migration-window-v83-reference.json';
export const V83_MANIFEST=[
 step(84,'prediction_shadow_artifact_witness','c0aaf0b054c56fbccdc6210e8519c1d6104b4a04','f8c791a50127753b0f0fdc6f5650f98358ab53b9c511c88b6f9da1038ba09363','AIR-926'),
 step(85,'film_prediction_reconciliation_decision','c87b8c9ed8f3fe68db910a9fa018538e72591b44','5590902fc47dfdf37706b5b0cbe8543037f8b2d5925bdda4f6170a91c250bcbd','AIR-926'),
 step(86,'prediction_recovery_canonical_owner','f3797926c9f99f86e72e06510d2e695e46e9b04c','d1f4f462ac3d9484734ba386111dcfd2838c857a553ac37e2b707c59bd36eeee','AIR-926'),
];
export const v83ManifestText=(root=ROOT)=>V83_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv83-reference '+sha256(fs.readFileSync(path.join(root,V83_REFERENCE_FILE)))+'\n';
export const v83ManifestSha256=(root=ROOT)=>sha256(v83ManifestText(root));
const v83Cache=new Map();
export function loadV83Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V83_REFERENCE_FILE)),key=sha256(bytes);
 if(v83Cache.has(key))return v83Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v83'||data.baseVersion!==V83_BASE||data.endVersion!==V83_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V83_BASE||entry.toVersion!==V83_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V83_BASE,current);
 for(let version=V83_BASE+1;version<=V83_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v83Cache.set(key,loaded);
 return loaded;
}
export function chainReportV83(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V83_BASE||version>V83_END)return empty;
 const {at,transient:transientNames}=loadV83Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V83_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V83_END;v++)if(at.get(v).has(name)&&!at.get(V83_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const RECOVERY_ROW_SQL='SELECT cohort_id, canonical_film_id, film_id, tmdb, lid, mode, prediction_token, fingerprint_token, state, created_at, expires_at, closed_at FROM prediction_recovery_intent ORDER BY cohort_id, canonical_film_id, COALESCE(film_id,\'\')';
async function carrierFactV83(binding,state){
 const names=new Set(state.master.map(row=>row.name));
 const sqlOf=name=>{const row=state.master.find(r=>r.name===name&&r.sql);return row?String(row.sql):null;};
 const recoverySql=sqlOf('prediction_recovery_intent');
 const recovery=await rowsOf(binding,RECOVERY_ROW_SQL);
 const revisionRows=await rowsOf(binding,'SELECT revision FROM prediction_recovery_revision WHERE id=1');
 if(revisionRows.length!==1||!Number.isFinite(Number(revisionRows[0].revision)))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 const aliases=await rowsOf(binding,"SELECT canonical_film_id AS id, COUNT(*) AS n FROM prediction_recovery_intent WHERE state='active' GROUP BY canonical_film_id HAVING COUNT(*)>1");
 const witnessRows=names.has('film_prediction_shadow_artifact')?(await factOf(binding,'SELECT COUNT(*) AS n FROM film_prediction_shadow_artifact','n')).n:null;
 const decisionRows=names.has('film_prediction_reconciliation_decision')?(await factOf(binding,'SELECT COUNT(*) AS n FROM film_prediction_reconciliation_decision','n')).n:null;
 return {
  witness:names.has('film_prediction_shadow_artifact'),
  decision:names.has('film_prediction_reconciliation_decision'),
  decisionTriggers:['film_prediction_reconciliation_decision_no_update','film_prediction_reconciliation_decision_no_delete','film_prediction_reconciliation_decision_sequence'].every(name=>names.has(name)),
  recoveryCanonicalPk:recoverySql!==null&&/PRIMARY KEY \(cohort_id, canonical_film_id\)/.test(recoverySql),
  recoveryCanonicalIndex:names.has('prediction_recovery_intent_one_active_canonical'),
  recoveryNext:names.has('prediction_recovery_intent_next'),
  witnessRows,decisionRows,
  recovery,revision:Number(revisionRows[0].revision),
  aliasConflicts:aliases.length,
 };
}
async function windowFactsV83(binding,state){
 const carrier=await acceptanceProbe(()=>carrierFactV83(binding,state));
 return {carrier:carrier.ok?carrier.value:null,carrierReadable:carrier.ok};
}
function preservedProblemsV83(before,after){
 const b=before.windowFacts&&before.windowFacts.carrier,a=after&&after.windowFacts&&after.windowFacts.carrier;
 if(!b||!a)return ['carrier_unreadable'];
 const problems=[];
 if(stable(b.recovery)!==stable(a.recovery))problems.push('recovery_row_lost');
 if(b.revision!==a.revision)problems.push('recovery_revision_drift');
 if(a.witness&&a.witnessRows!==0)problems.push('witness_rows_present');
 if(a.decision&&a.decisionRows!==0)problems.push('decision_rows_present');
 return [...new Set(problems)];
}
function carrierProblemsV83(carrier,readable,item){
 if(!readable||!carrier)return ['carrier_unreadable'];
 const problems=[];
 if(item.to>=84&&!carrier.witness)problems.push('witness_missing');
 if(item.to>=85&&(!carrier.decision||!carrier.decisionTriggers))problems.push('decision_missing');
 if(item.to>=86&&(!carrier.recoveryCanonicalPk||!carrier.recoveryCanonicalIndex||carrier.recoveryNext))problems.push('recovery_not_rebuilt');
 if(carrier.witness&&carrier.witnessRows!==0)problems.push('witness_rows_present');
 if(carrier.decision&&carrier.decisionRows!==0)problems.push('decision_rows_present');
 return problems;
}
export function classifyV83(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,carrier=facts&&facts.carrier;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?[...carrierProblemsV83(carrier,facts&&facts.carrierReadable,item),...preservedProblemsV83(before,after)]:[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV83(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V83_BASE||version>V83_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V83_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||!facts.carrierReadable||!facts.carrier)return {decision:'state_unreadable'};
 if(facts.carrier.recoveryNext)return {decision:'partial_schema'};
 if(version===85&&facts.carrier.aliasConflicts>0)return {decision:'recovery_alias_conflict'};
 return {decision:'apply',next:version+1};
}
export async function readV83(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV83(state,{root});
 state.windowFacts=await windowFactsV83(binding,state);
 return state;
}
const imageOfV83=state=>({schemaVersion:state.schemaVersion,carrier:state.windowFacts?.carrier??null});
const v83View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v83',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV83(state)}:null;
export const v83ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V83_REFERENCE_FILE)));
const v83Step=version=>V83_MANIFEST.find(item=>item.version===version)||null;
export async function executeV83(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v83';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV83(binding,{root});
 const digest=v83ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V83_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V83_END).sort();
  return {operation:'status',window:'v83',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v83ReferenceSha256(root),filesPinned:pins,
   files:V83_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v83View(current),
   plan:Object.fromEntries(V83_TARGETS.map(target=>[target,{remaining:current.schemaVersion===null?null:V83_MANIFEST.filter(item=>item.version>current.schemaVersion&&item.version<=target).map(item=>item.version),...decideV83(current,{through:target})}])),
   externalValidity:'Structural landing is the exact target version, one contract row and a verified chain. 0084 and 0085 create empty tables. 0086 rebuilds prediction_recovery_intent, copies every existing row and refuses two active aliases of one Film. Carrier acceptance is separate: recovery rows and revision unchanged, witness and decision tables empty. Any other readback is a known landing that is committed and not accepted, with the specific problem, and is never retried. Only a schema landing that is not positively observed stays unknown. Each file is one atomic batch. Number assignment is not an apply GO.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 let observedMs=startedMs;
 for(;;){
  const verdict=decideV83(current,{through,start:done.length?current.schemaVersion:start,apply:true});
  if(verdict.decision==='already_at_target'&&done.length)return {operation:'apply',window:'v83',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...done],after:v83View(current)};
  if(verdict.decision==='already_at_target')return {operation:'apply',window:'v83',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v83View(current)};
  if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[...done],...(verdict.detail?{detail:verdict.detail}:{}),state:v83View(current)});
  const item=v83Step(verdict.next);
  const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
  const boundaryMs=clock();
  if(boundaryMs-observedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:boundaryMs-observedMs});
  const freshStartMs=clock();
  if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),['before'+item.version]:mark};}
  const fresh=await readV83(binding,{root});
  const sendMs=clock();
  if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[...done],state:v83View(fresh),beforeImage:imageOfV83(current)});
  const again=decideV83(fresh,{through,start:item.from,apply:true});
  if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[...done],...(again.detail?{detail:again.detail}:{}),state:v83View(fresh),beforeImage:imageOfV83(current)});
  if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[...done],elapsedMs:sendMs-freshStartMs});
  if(preservedProblemsV83(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[...done],state:v83View(fresh),beforeImage:imageOfV83(current)});
  current=fresh;
  ctx.beforeImage=imageOfV83(current);
  ctx.submitted={version:item.version,file:path.basename(item.file)};
  ctx.track('unknown');
  const finish=(after,transport,outcome)=>{
   const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[...done],state:v83View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
   if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
    ctx.track('committed');
    done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
    ctx.submitted=null;
    return {ok:true};
   }
   if(outcome.landing==='landed'&&outcome.invariants==='failed'){
    ctx.track('committed');
    throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
   }
   if(outcome.landing==='not_landed'){
    ctx.track(done.length?'committed':'none');
    throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
   }
   ctx.track('unknown');
   throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
  };
  let landedAfter=null,transport='ok';
  try{await binding.batch(fileStatements);}
  catch(error){
   if(error instanceof OperatorStop){ctx.track(done.length?'committed':'none');throw error;}
   transport=error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response';
   try{landedAfter=await readV83(binding,{root});}catch{landedAfter=null;}
   finish(landedAfter,transport,classifyV83(current,landedAfter,item));
  }
  if(!landedAfter){
   try{landedAfter=await readV83(binding,{root});}catch{landedAfter=null;}
   finish(landedAfter,'ok',classifyV83(current,landedAfter,item));
  }
  if(item.to>=through)return {operation:'apply',window:'v83',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v83View(landedAfter)};
  observedMs=clock();
  current=await readV83(binding,{root});
 }
}


// ---- AIR-800: one-file window v86 -> v87 (0087 event_publication split retirement). Same operator, not a second one.
// Number 0087 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO. Not applied.
export const V86_BASE=86;
export const V86_END=87;
export const V86_TARGETS=[87];
export const V86_REFERENCE_FILE='scripts/d1-migration-window-v86-reference.json';
export const V86_MANIFEST=[
 step(87,'event_publication_split_retirement','04fb128e8b05d31a05af10949ae873e9ae081b2c','16b8759f41bf345ce1aec06e6a31bfe10fee893cc8107c5fb64ec0b8b416fdbd','AIR-800'),
];
const PUBLICATION_SPLIT_OBJECTS=Object.freeze([
 'event_publication','event_publication_by_type',
 'event_publication_insert_conflict','event_publication_no_update','event_publication_no_delete',
 'letterboxd_slot_pub_mode_frozen','pub_mode_frozen_producer_outcome','catalog_enrichment_tick_pub_mode_frozen',
]);
export const v86ManifestText=(root=ROOT)=>V86_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv86-reference '+sha256(fs.readFileSync(path.join(root,V86_REFERENCE_FILE)))+'\n';
export const v86ManifestSha256=(root=ROOT)=>sha256(v86ManifestText(root));
const v86Cache=new Map();
export function loadV86Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V86_REFERENCE_FILE)),key=sha256(bytes);
 if(v86Cache.has(key))return v86Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v86'||data.baseVersion!==V86_BASE||data.endVersion!==V86_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V86_BASE||entry.toVersion!==V86_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V86_BASE,current);
 for(let version=V86_BASE+1;version<=V86_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v86Cache.set(key,loaded);
 return loaded;
}
export function chainReportV86(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V86_BASE||version>V86_END)return empty;
 const {at,transient:transientNames}=loadV86Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V86_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V86_END;v++)if(at.get(v).has(name)&&!at.get(V86_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
function publicationSplitPresent(master){
 const names=new Set(master.map(row=>row.name));
 return PUBLICATION_SPLIT_OBJECTS.every(name=>names.has(name));
}
function publicationSplitGone(master){
 const names=new Set(master.map(row=>row.name));
 return PUBLICATION_SPLIT_OBJECTS.every(name=>!names.has(name));
}
function pubModePresent(master,table){
 const row=master.find(item=>item.type==='table'&&item.name===table&&item.sql);
 return !!(row&&/\bpub_mode INTEGER CHECK \(pub_mode IS NULL OR pub_mode = 2\)/.test(String(row.sql)));
}
async function familyFactV86(binding,state){
 const names=new Set(state.master.map(row=>row.name));
 const modes={letterboxd_slot:pubModePresent(state.master,'letterboxd_slot'),canonical_producer_outcome:pubModePresent(state.master,'canonical_producer_outcome'),catalog_enrichment_tick:pubModePresent(state.master,'catalog_enrichment_tick')};
 const publication=names.has('event_publication')?(await factOf(binding,'SELECT COUNT(*) AS n FROM event_publication','n')).n:0;
 const seqRows=await rowsOf(binding,"SELECT seq FROM sqlite_sequence WHERE name='event_publication'");
 const nonNull=async(table,present)=>present?(await factOf(binding,'SELECT COUNT(*) AS n FROM '+table+' WHERE pub_mode IS NOT NULL','n')).n:0;
 const slotPub=await nonNull('letterboxd_slot',modes.letterboxd_slot);
 const outcomePub=await nonNull('canonical_producer_outcome',modes.canonical_producer_outcome);
 const tickPub=await nonNull('catalog_enrichment_tick',modes.catalog_enrichment_tick);
 const slots=(await factOf(binding,'SELECT COUNT(*) AS n FROM letterboxd_slot','n')).n;
 const outcomes=(await factOf(binding,'SELECT COUNT(*) AS n FROM canonical_producer_outcome','n')).n;
 const ticks=(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_tick','n')).n;
 const events=(await factOf(binding,'SELECT COUNT(*) AS n FROM event_record','n')).n;
 const markerRows=await rowsOf(binding,'SELECT mode, generation, switched_at FROM event_authority WHERE id=1');
 if(markerRows.length!==1)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return {
  objectsPresent:publicationSplitPresent(state.master),
  objectsGone:publicationSplitGone(state.master),
  pubMode:modes,
  publicationRows:publication,publicationSequence:seqRows.length,
  pubModeNonNull:{letterboxd_slot:slotPub,canonical_producer_outcome:outcomePub,catalog_enrichment_tick:tickPub},
  carrierRows:{letterboxd_slot:slots,canonical_producer_outcome:outcomes,catalog_enrichment_tick:ticks,event_record:events},
  marker:{mode:String(markerRows[0].mode),generation:Number(markerRows[0].generation),switchedAt:markerRows[0].switched_at==null?null:String(markerRows[0].switched_at)},
 };
}
async function windowFactsV86(binding,state){
 const family=await acceptanceProbe(()=>familyFactV86(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function familyEmpty(family){
 return family&&family.publicationRows===0&&family.publicationSequence===0
  &&family.pubModeNonNull.letterboxd_slot===0&&family.pubModeNonNull.canonical_producer_outcome===0&&family.pubModeNonNull.catalog_enrichment_tick===0;
}
function preservedProblemsV86(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 const problems=[];
 if(stable(b.carrierRows)!==stable(a.carrierRows))problems.push('carrier_rows_changed');
 if(b.marker.mode!==a.marker.mode||b.marker.generation!==a.marker.generation||b.marker.switchedAt!==a.marker.switchedAt)problems.push('marker_drift');
 return problems;
}
export function classifyV86(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&family&&family.objectsGone
  &&!family.pubMode.letterboxd_slot&&!family.pubMode.canonical_producer_outcome&&!family.pubMode.catalog_enrichment_tick;
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&family&&family.objectsPresent
  &&family.pubMode.letterboxd_slot&&family.pubMode.canonical_producer_outcome&&family.pubMode.catalog_enrichment_tick;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV86(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV86(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V86_BASE||version>V86_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V86_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!facts.family.objectsPresent||!facts.family.pubMode.letterboxd_slot||!facts.family.pubMode.canonical_producer_outcome||!facts.family.pubMode.catalog_enrichment_tick)return {decision:'partial_schema'};
 if(!familyEmpty(facts.family))return {decision:'publication_family_not_empty'};
 return {decision:'apply',next:87};
}
export async function readV86(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV86(state,{root});
 state.windowFacts=await windowFactsV86(binding,state);
 return state;
}
const imageOfV86=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v86View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v86',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV86(state)}:null;
export const v86ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V86_REFERENCE_FILE)));
export async function executeV86(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v86';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV86(binding,{root});
 const digest=v86ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V86_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V86_END).sort();
  return {operation:'status',window:'v86',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v86ReferenceSha256(root),filesPinned:pins,
   files:V86_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v86View(current),
   plan:{87:{remaining:current.schemaVersion===null?null:current.schemaVersion<87?[87]:[],...decideV86(current,{through:87})}},
   externalValidity:'Structural landing is version 87, one contract row, a verified chain, no 0057 objects and no pub_mode column. The family must be empty before the batch (zero event_publication rows, no sqlite_sequence row, every pub_mode NULL). Carrier row counts and the event_authority marker are preserved. A non-empty family is refused before any write. The operator cannot see the serving Worker: apply only after the probe that treats post-57 absence as absent is at 100%. No Cloudflare flag write, no R2 delete. Number assignment is not an apply GO. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V86_MANIFEST[0];
 const verdict=decideV86(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v86',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v86View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v86View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before87:mark};}
 const fresh=await readV86(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v86View(fresh),beforeImage:imageOfV86(current)});
 const again=decideV86(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v86View(fresh),beforeImage:imageOfV86(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV86(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v86View(fresh),beforeImage:imageOfV86(current)});
 current=fresh;
 ctx.beforeImage=imageOfV86(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v86View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v86',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v86View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV86(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV86(current,after,item));
 }
 let after=null;
 try{after=await readV86(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV86(current,after,item));
}

// ---- AIR-738: one-file window v87 -> v88 (0088 inert Catalog Enrichment episode schema). Same operator, not a second one.
// Number 0088 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO. Not applied. AIR-739 is not this window.
export const V87_BASE=87;
export const V87_END=88;
export const V87_TARGETS=[88];
export const V87_REFERENCE_FILE='scripts/d1-migration-window-v87-reference.json';
export const V87_MANIFEST=[
 step(88,'catalog_enrichment_episode','9447aabace96371b866b61c8b7219849c104c34f','e2247128c6d4550cd40dde6756d8acf4b6ed1d98e980e710eb06c9b4b2916222','AIR-738'),
];
const EPISODE_OBJECTS=Object.freeze([
 'catalog_enrichment_episode','catalog_enrichment_tick_gen',
 'catalog_enrichment_episode_open','catalog_enrichment_episode_owed',
 'catalog_enrichment_episode_sealed','catalog_enrichment_episode_keep',
]);
export const v87ManifestText=(root=ROOT)=>V87_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv87-reference '+sha256(fs.readFileSync(path.join(root,V87_REFERENCE_FILE)))+'\n';
export const v87ManifestSha256=(root=ROOT)=>sha256(v87ManifestText(root));
const v87Cache=new Map();
export function loadV87Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V87_REFERENCE_FILE)),key=sha256(bytes);
 if(v87Cache.has(key))return v87Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v87'||data.baseVersion!==V87_BASE||data.endVersion!==V87_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V87_BASE||entry.toVersion!==V87_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V87_BASE,current);
 for(let version=V87_BASE+1;version<=V87_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v87Cache.set(key,loaded);
 return loaded;
}
export function chainReportV87(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V87_BASE||version>V87_END)return empty;
 const {at,transient:transientNames}=loadV87Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V87_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V87_END;v++)if(at.get(v).has(name)&&!at.get(V87_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
function masterSql(master,type,name){
 const row=master.find(item=>item.type===type&&item.name===name&&item.sql);
 return row?String(row.sql):'';
}
function episodeObjectsPresent(master){
 const names=new Set(master.map(row=>row.name));
 return EPISODE_OBJECTS.every(name=>names.has(name));
}
function episodeObjectsGone(master){
 const names=new Set(master.map(row=>row.name));
 return EPISODE_OBJECTS.every(name=>!names.has(name));
}
function attemptGenPresent(master,table){
 return /\battempt_gen INTEGER CHECK \(attempt_gen IS NULL OR attempt_gen >= 1\)/.test(masterSql(master,'table',table));
}
function coveredPresent(master){
 return /\bcovered INTEGER CHECK \(covered IS NULL OR covered = 1\)/.test(masterSql(master,'table','catalog_enrichment_tick'));
}
function pendingDuePresent(master){
 return !!masterSql(master,'index','catalog_enrichment_tick_pending_due');
}
function pendingDueCovered(master){
 return /AND covered IS NULL/.test(masterSql(master,'index','catalog_enrichment_tick_pending_due'));
}
async function familyFactV87(binding,state){
 const names=new Set(state.master.map(row=>row.name));
 const episodeTable=names.has('catalog_enrichment_episode');
 const episodeRows=episodeTable?(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_episode','n')).n:0;
 const ticks=(await factOf(binding,'SELECT COUNT(*) AS n FROM catalog_enrichment_tick','n')).n;
 const runs=(await factOf(binding,'SELECT COUNT(*) AS n FROM projection_run','n')).n;
 return {
  objectsPresent:episodeObjectsPresent(state.master),
  objectsGone:episodeObjectsGone(state.master),
  attemptGen:{projection_run:attemptGenPresent(state.master,'projection_run'),catalog_enrichment_tick:attemptGenPresent(state.master,'catalog_enrichment_tick')},
  covered:coveredPresent(state.master),
  pendingDue:pendingDuePresent(state.master),
  pendingDueCovered:pendingDueCovered(state.master),
  episodeRows,
  carrierRows:{catalog_enrichment_tick:ticks,projection_run:runs},
 };
}
async function windowFactsV87(binding,state){
 const family=await acceptanceProbe(()=>familyFactV87(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV87(family){
 return family&&family.objectsGone&&!family.attemptGen.projection_run&&!family.attemptGen.catalog_enrichment_tick&&!family.covered&&family.pendingDue&&!family.pendingDueCovered;
}
function landedShapeV87(family){
 return family&&family.objectsPresent&&family.attemptGen.projection_run&&family.attemptGen.catalog_enrichment_tick&&family.covered&&family.pendingDue&&family.pendingDueCovered&&family.episodeRows===0;
}
function preservedProblemsV87(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 const problems=[];
 if(a.episodeRows!==0)problems.push('episode_row_written');
 if(b.episodeRows!==0)problems.push('episode_not_empty_before');
 return problems;
}
export function classifyV87(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV87(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV87(family)&&family.episodeRows===0;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV87(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV87(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V87_BASE||version>V87_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V87_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV87(facts.family))return {decision:'partial_schema'};
 if(facts.family.episodeRows!==0)return {decision:'episode_not_empty'};
 return {decision:'apply',next:88};
}
export async function readV87(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV87(state,{root});
 state.windowFacts=await windowFactsV87(binding,state);
 return state;
}
const imageOfV87=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v87View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v87',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV87(state)}:null;
export const v87ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V87_REFERENCE_FILE)));
export async function executeV87(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v87';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV87(binding,{root});
 const digest=v87ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V87_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V87_END).sort();
  return {operation:'status',window:'v87',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v87ReferenceSha256(root),filesPinned:pins,
   files:V87_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v87View(current),
   plan:{88:{remaining:current.schemaVersion===null?null:current.schemaVersion<88?[88]:[],...decideV87(current,{through:88})}},
   externalValidity:'Structural landing is version 88, one contract row, a verified chain, the episode objects and attempt_gen/covered columns present, catalog_enrichment_tick_pending_due rebuilt with AND covered IS NULL, and catalog_enrichment_episode empty. Tick and projection_run counts are status facts, not a stop: concurrent Catalog Enrichment ticks must not fail landing. The operator writes no episode row and does not start AIR-739. Number assignment is not an apply GO. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V87_MANIFEST[0];
 const verdict=decideV87(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v87',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v87View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v87View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before88:mark};}
 const fresh=await readV87(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v87View(fresh),beforeImage:imageOfV87(current)});
 const again=decideV87(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v87View(fresh),beforeImage:imageOfV87(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV87(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v87View(fresh),beforeImage:imageOfV87(current)});
 current=fresh;
 ctx.beforeImage=imageOfV87(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v87View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v87',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v87View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV87(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV87(current,after,item));
 }
 let after=null;
 try{after=await readV87(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV87(current,after,item));
}



// ---- AIR-913: one-file window v88 -> v89 (0089 nullable personal_sync_run.working_json). Same operator, not a second one.
// Number 0089 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
export const V88_BASE=88;
export const V88_END=89;
export const V88_TARGETS=[89];
export const V88_REFERENCE_FILE='scripts/d1-migration-window-v88-reference.json';
export const V88_MANIFEST=[
 step(89,'personal_sync_run_working','77f9f9767f9e530630494f0d58d54537b9feedd5','39d313c0e40359a993b16d5e1bf1743084bb770f007aa280fb98a928bd40d444','AIR-913'),
];
export const v88ManifestText=(root=ROOT)=>V88_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv88-reference '+sha256(fs.readFileSync(path.join(root,V88_REFERENCE_FILE)))+'\n';
export const v88ManifestSha256=(root=ROOT)=>sha256(v88ManifestText(root));
const v88Cache=new Map();
export function loadV88Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V88_REFERENCE_FILE)),key=sha256(bytes);
 if(v88Cache.has(key))return v88Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v88'||data.baseVersion!==V88_BASE||data.endVersion!==V88_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V88_BASE||entry.toVersion!==V88_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V88_BASE,current);
 for(let version=V88_BASE+1;version<=V88_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v88Cache.set(key,loaded);
 return loaded;
}
export function chainReportV88(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V88_BASE||version>V88_END)return empty;
 const {at,transient:transientNames}=loadV88Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V88_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V88_END;v++)if(at.get(v).has(name)&&!at.get(V88_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
function workingJsonPresent(master){
 return /\bworking_json TEXT CHECK \(working_json IS NULL OR \(length\(working_json\) BETWEEN 1 AND 1500000\)\)/.test(masterSql(master,'table','personal_sync_run'));
}
async function familyFactV88(binding,state){
 const runs=(await factOf(binding,'SELECT COUNT(*) AS n FROM personal_sync_run','n')).n;
 const present=workingJsonPresent(state.master);
 const filled=present?(await factOf(binding,'SELECT COUNT(*) AS n FROM personal_sync_run WHERE working_json IS NOT NULL','n')).n:0;
 return {workingJson:present,syncRunRows:runs,workingJsonFilled:filled};
}
async function windowFactsV88(binding,state){
 const family=await acceptanceProbe(()=>familyFactV88(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV88(family){return family&&family.workingJson===false&&family.workingJsonFilled===0;}
function landedShapeV88(family){return family&&family.workingJson===true&&family.workingJsonFilled===0;}
function preservedProblemsV88(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 const problems=[];
 if(a.workingJsonFilled!==0)problems.push('working_json_written');
 if(b.syncRunRows!==a.syncRunRows)problems.push('sync_run_count_changed');
 return problems;
}
export function classifyV88(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV88(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV88(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV88(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV88(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V88_BASE||version>V88_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V88_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV88(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:89};
}
export async function readV88(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV88(state,{root});
 state.windowFacts=await windowFactsV88(binding,state);
 return state;
}
const imageOfV88=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v88View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v88',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV88(state)}:null;
export const v88ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V88_REFERENCE_FILE)));
export async function executeV88(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v88';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV88(binding,{root});
 const digest=v88ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V88_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V88_END).sort();
  return {operation:'status',window:'v88',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v88ReferenceSha256(root),filesPinned:pins,
   files:V88_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v88View(current),
   plan:{89:{remaining:current.schemaVersion===null?null:current.schemaVersion<89?[89]:[],...decideV88(current,{through:89})}},
   externalValidity:'Structural landing is version 89, one contract row, a verified chain, and personal_sync_run.working_json present with no filled working_json. The sync-run row count is preserved. The operator writes no run payload. Number assignment is not an apply GO. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V88_MANIFEST[0];
 const verdict=decideV88(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v88',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v88View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v88View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before89:mark};}
 const fresh=await readV88(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v88View(fresh),beforeImage:imageOfV88(current)});
 const again=decideV88(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v88View(fresh),beforeImage:imageOfV88(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV88(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v88View(fresh),beforeImage:imageOfV88(current)});
 current=fresh;
 ctx.beforeImage=imageOfV88(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v88View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v88',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v88View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV88(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV88(current,after,item));
 }
 let after=null;
 try{after=await readV88(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV88(current,after,item));
}

// ---- AIR-913: one-file window v89 -> v90 (0090 empty personal_import_chunk_candidates). Same operator, not a second one.
// Number 0090 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied. 0089 must already be applied.
export const V89_BASE=89;
export const V89_END=90;
export const V89_TARGETS=[90];
export const V89_REFERENCE_FILE='scripts/d1-migration-window-v89-reference.json';
export const V89_MANIFEST=[
 step(90,'personal_import_chunk_candidates','37d38e0ecac07a3baf858d693498be182d9ea39e','135cf8417f7a29cdefe2c22370b563ddf66a5fc87c8e88300cb7b5d7c04d6a20','AIR-913'),
];
export const v89ManifestText=(root=ROOT)=>V89_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv89-reference '+sha256(fs.readFileSync(path.join(root,V89_REFERENCE_FILE)))+'\n';
export const v89ManifestSha256=(root=ROOT)=>sha256(v89ManifestText(root));
const v89Cache=new Map();
export function loadV89Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V89_REFERENCE_FILE)),key=sha256(bytes);
 if(v89Cache.has(key))return v89Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v89'||data.baseVersion!==V89_BASE||data.endVersion!==V89_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V89_BASE||entry.toVersion!==V89_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V89_BASE,current);
 for(let version=V89_BASE+1;version<=V89_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v89Cache.set(key,loaded);
 return loaded;
}
export function chainReportV89(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V89_BASE||version>V89_END)return empty;
 const {at,transient:transientNames}=loadV89Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V89_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V89_END;v++)if(at.get(v).has(name)&&!at.get(V89_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
function candidatesPresent(master){
 return !!masterSql(master,'table','personal_import_chunk_candidates');
}
async function familyFactV89(binding,state){
 const present=candidatesPresent(state.master);
 const rows=present?(await factOf(binding,'SELECT COUNT(*) AS n FROM personal_import_chunk_candidates','n')).n:0;
 return {candidatesTable:present,candidateRows:rows,workingJson:workingJsonPresent(state.master)};
}
async function windowFactsV89(binding,state){
 const family=await acceptanceProbe(()=>familyFactV89(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV89(family){return family&&family.workingJson===true&&family.candidatesTable===false&&family.candidateRows===0;}
function landedShapeV89(family){return family&&family.workingJson===true&&family.candidatesTable===true&&family.candidateRows===0;}
function preservedProblemsV89(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 const problems=[];
 if(a.candidateRows!==0)problems.push('candidate_row_written');
 if(b.candidateRows!==0)problems.push('candidates_not_empty_before');
 return problems;
}
export function classifyV89(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV89(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV89(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV89(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV89(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V89_BASE||version>V89_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V89_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV89(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:90};
}
export async function readV89(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV89(state,{root});
 state.windowFacts=await windowFactsV89(binding,state);
 return state;
}
const imageOfV89=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v89View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v89',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV89(state)}:null;
export const v89ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V89_REFERENCE_FILE)));
export async function executeV89(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v89';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV89(binding,{root});
 const digest=v89ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V89_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V89_END).sort();
  return {operation:'status',window:'v89',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v89ReferenceSha256(root),filesPinned:pins,
   files:V89_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v89View(current),
   plan:{90:{remaining:current.schemaVersion===null?null:current.schemaVersion<90?[90]:[],...decideV89(current,{through:90})}},
   externalValidity:'Structural landing is version 90, one contract row, a verified chain, personal_sync_run.working_json still present, and personal_import_chunk_candidates empty. The operator writes no candidates row. Number assignment is not an apply GO. 0089 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V89_MANIFEST[0];
 const verdict=decideV89(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v89',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v89View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v89View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before90:mark};}
 const fresh=await readV89(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v89View(fresh),beforeImage:imageOfV89(current)});
 const again=decideV89(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v89View(fresh),beforeImage:imageOfV89(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV89(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v89View(fresh),beforeImage:imageOfV89(current)});
 current=fresh;
 ctx.beforeImage=imageOfV89(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v89View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v89',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v89View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV89(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV89(current,after,item));
 }
 let after=null;
 try{after=await readV89(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV89(current,after,item));
}

// ---- AIR-976: one-file window v90 -> v91 (0091 nullable published_epg_generation.discovery_replayed_at). Same operator, not a second one.
// Number 0091 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied. 0090 must already be applied.
export const V90_BASE=90;
export const V90_END=91;
export const V90_TARGETS=[91];
export const V90_REFERENCE_FILE='scripts/d1-migration-window-v90-reference.json';
export const V90_MANIFEST=[
 step(91,'discovery_replayed_mark','9f9a5d47d06f45b76f2a7ccc7cd9c420fc9596dd','cc954d009e3ccff8e9c3888f4331932f13488101a88f21af69b93a30888a3ba1','AIR-976'),
];
export const v90ManifestText=(root=ROOT)=>V90_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv90-reference '+sha256(fs.readFileSync(path.join(root,V90_REFERENCE_FILE)))+'\n';
export const v90ManifestSha256=(root=ROOT)=>sha256(v90ManifestText(root));
const v90Cache=new Map();
export function loadV90Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V90_REFERENCE_FILE)),key=sha256(bytes);
 if(v90Cache.has(key))return v90Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v90'||data.baseVersion!==V90_BASE||data.endVersion!==V90_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V90_BASE||entry.toVersion!==V90_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V90_BASE,current);
 for(let version=V90_BASE+1;version<=V90_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v90Cache.set(key,loaded);
 return loaded;
}
export function chainReportV90(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V90_BASE||version>V90_END)return empty;
 const {at,transient:transientNames}=loadV90Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V90_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V90_END;v++)if(at.get(v).has(name)&&!at.get(V90_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
function replayedMarkPresent(master){
 return /\bdiscovery_replayed_at TEXT\b/.test(masterSql(master,'table','published_epg_generation'));
}
async function familyFactV90(binding,state){
 const present=replayedMarkPresent(state.master);
 const generations=(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_generation','n')).n;
 const marked=present?(await factOf(binding,'SELECT COUNT(*) AS n FROM published_epg_generation WHERE discovery_replayed_at IS NOT NULL','n')).n:0;
 return {markColumn:present,generationRows:generations,markedRows:marked};
}
async function windowFactsV90(binding,state){
 const family=await acceptanceProbe(()=>familyFactV90(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// A mark can legitimately appear right after the column does: Discovery writes it under its own lease after a real replay lap. So the landed shape does not demand zero marks;
// the operator itself writes none (one DDL statement), and the before image records how many there were.
function predecessorShapeV90(family){return !!family&&family.markColumn===false&&family.markedRows===0&&Number.isInteger(family.generationRows);}
function landedShapeV90(family){return !!family&&family.markColumn===true&&Number.isInteger(family.generationRows)&&Number.isInteger(family.markedRows);}
function preservedProblemsV90(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 const problems=[];
 // The EPG publisher may add a generation row between the two reads; no generation row may disappear.
 if(a.generationRows<b.generationRows)problems.push('generation_rows_lost');
 return problems;
}
export function classifyV90(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV90(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV90(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV90(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV90(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V90_BASE||version>V90_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V90_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV90(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:91};
}
export async function readV90(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV90(state,{root});
 state.windowFacts=await windowFactsV90(binding,state);
 return state;
}
const imageOfV90=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v90View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v90',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV90(state)}:null;
export const v90ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V90_REFERENCE_FILE)));
export async function executeV90(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v90';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV90(binding,{root});
 const digest=v90ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V90_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V90_END).sort();
  return {operation:'status',window:'v90',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v90ReferenceSha256(root),filesPinned:pins,
   files:V90_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v90View(current),
   plan:{91:{remaining:current.schemaVersion===null?null:current.schemaVersion<91?[91]:[],...decideV90(current,{through:91})}},
   externalValidity:'Structural landing is version 91, one contract row, a verified chain, and published_epg_generation.discovery_replayed_at present. The operator writes no mark and no row: one atomic DDL batch, no backfill. A Discovery mark may appear after the column does; it is the product behaviour, not an apply effect. Number assignment is not an apply GO. 0090 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V90_MANIFEST[0];
 const verdict=decideV90(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v90',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v90View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v90View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before91:mark};}
 const fresh=await readV90(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v90View(fresh),beforeImage:imageOfV90(current)});
 const again=decideV90(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v90View(fresh),beforeImage:imageOfV90(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV90(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v90View(fresh),beforeImage:imageOfV90(current)});
 current=fresh;
 ctx.beforeImage=imageOfV90(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v90View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v90',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v90View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV90(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV90(current,after,item));
 }
 let after=null;
 try{after=await readV90(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV90(current,after,item));
}

// ---- AIR-982: one-file window v91 -> v92 (0092 inert derived Person search index). Same operator, not a second one.
// Number 0092 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied. 0091 must already be applied.
export const V91_BASE=91;
export const V91_END=92;
export const V91_TARGETS=[92];
export const V91_REFERENCE_FILE='scripts/d1-migration-window-v91-reference.json';
export const V91_MANIFEST=[
 step(92,'person_search_index','b08561de0c81dfdc8d69479ce6600cf79dc6828f','8d6e5920fee9e1ae38e0d7f77a6c1e2a19fb69287801a1a4a02491de42d95a99','AIR-982'),
];
export const v91ManifestText=(root=ROOT)=>V91_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv91-reference '+sha256(fs.readFileSync(path.join(root,V91_REFERENCE_FILE)))+'\n';
export const v91ManifestSha256=(root=ROOT)=>sha256(v91ManifestText(root));
const v91Cache=new Map();
export function loadV91Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V91_REFERENCE_FILE)),key=sha256(bytes);
 if(v91Cache.has(key))return v91Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v91'||data.baseVersion!==V91_BASE||data.endVersion!==V91_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V91_BASE||entry.toVersion!==V91_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V91_BASE,current);
 for(let version=V91_BASE+1;version<=V91_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v91Cache.set(key,loaded);
 return loaded;
}
export function chainReportV91(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V91_BASE||version>V91_END)return empty;
 const {at,transient:transientNames}=loadV91Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V91_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V91_END;v++)if(at.get(v).has(name)&&!at.get(V91_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const PERSON_SEARCH_OBJECTS=[['table','person_search_term'],['index','person_search_term_by_person'],['table','person_search_sort'],['index','person_search_sort_order'],['table','person_search_state']];
async function familyFactV91(binding,state){
 const objects=PERSON_SEARCH_OBJECTS.filter(([type,name])=>state.master.some(row=>row.type===type&&row.name===name)).length;
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 const complete=objects===PERSON_SEARCH_OBJECTS.length;
 return {objects,
  termRows:complete?await count('SELECT COUNT(*) AS n FROM person_search_term'):0,
  sortRows:complete?await count('SELECT COUNT(*) AS n FROM person_search_sort'):0,
  markerRows:complete?await count('SELECT COUNT(*) AS n FROM person_search_state'):0,
  markerClosed:complete?await count("SELECT COUNT(*) AS n FROM person_search_state WHERE id=1 AND state='closed'"):0};
}
async function windowFactsV91(binding,state){
 const family=await acceptanceProbe(()=>familyFactV91(binding,state));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// Term and sort rows can legitimately appear right after the tables do: a canonical Person writer maintains the units of the Persons it changes. So the landed shape does not demand
// empty tables; the operator itself writes only the one closed marker row, and the marker stays closed until a separate GO.
function predecessorShapeV91(family){return !!family&&family.objects===0;}
function landedShapeV91(family){return !!family&&family.objects===PERSON_SEARCH_OBJECTS.length&&family.markerRows===1&&family.markerClosed===1&&Number.isInteger(family.termRows)&&Number.isInteger(family.sortRows);}
function preservedProblemsV91(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 return b&&a?[]:['family_unreadable'];
}
export function classifyV91(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV91(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV91(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV91(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV91(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V91_BASE||version>V91_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V91_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV91(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:92};
}
export async function readV91(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV91(state,{root});
 state.windowFacts=await windowFactsV91(binding,state);
 return state;
}
const imageOfV91=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v91View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v91',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV91(state)}:null;
export const v91ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V91_REFERENCE_FILE)));
export async function executeV91(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v91';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV91(binding,{root});
 const digest=v91ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V91_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V91_END).sort();
  return {operation:'status',window:'v91',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v91ReferenceSha256(root),filesPinned:pins,
   files:V91_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v91View(current),
   plan:{92:{remaining:current.schemaVersion===null?null:current.schemaVersion<92?[92]:[],...decideV91(current,{through:92})}},
   externalValidity:'Structural landing is version 92, one contract row, a verified chain, the three person_search tables and both indexes, and one closed marker row. One atomic DDL batch plus that row, no backfill. Person writers maintain units from then on, so term and sort rows may appear; that is product behaviour, not an apply effect. The reader stays unbuilt while the marker is closed. Number assignment is not an apply GO. 0091 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V91_MANIFEST[0];
 const verdict=decideV91(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v91',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v91View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v91View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before92:mark};}
 const fresh=await readV91(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v91View(fresh),beforeImage:imageOfV91(current)});
 const again=decideV91(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v91View(fresh),beforeImage:imageOfV91(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV91(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v91View(fresh),beforeImage:imageOfV91(current)});
 current=fresh;
 ctx.beforeImage=imageOfV91(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v91View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v91',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v91View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV91(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV91(current,after,item));
 }
 let after=null;
 try{after=await readV91(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV91(current,after,item));
}


// ---- AIR-1007: one-file window v92 -> v93 (0093 nullable Stage C row fields). Same operator, not a second one.
// Number 0093 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied. 0092 must already be applied.
export const V92_BASE=92;
export const V92_END=93;
export const V92_TARGETS=[93];
export const V92_REFERENCE_FILE='scripts/d1-migration-window-v92-reference.json';
export const V92_MANIFEST=[
 step(93,'personal_stage_c_fields','bb528f97f67f48a68e9278f6ca8304d4f45ed9b1','236abccf26a6c94456616878bc4f9995053f54b9ee91052e348949aceb5f3c66','AIR-1007'),
];
export const v92ManifestText=(root=ROOT)=>V92_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv92-reference '+sha256(fs.readFileSync(path.join(root,V92_REFERENCE_FILE)))+'\n';
export const v92ManifestSha256=(root=ROOT)=>sha256(v92ManifestText(root));
const v92Cache=new Map();
export function loadV92Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V92_REFERENCE_FILE)),key=sha256(bytes);
 if(v92Cache.has(key))return v92Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v92'||data.baseVersion!==V92_BASE||data.endVersion!==V92_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V92_BASE||entry.toVersion!==V92_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V92_BASE,current);
 for(let version=V92_BASE+1;version<=V92_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v92Cache.set(key,loaded);
 return loaded;
}
export function chainReportV92(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V92_BASE||version>V92_END)return empty;
 const {at,transient:transientNames}=loadV92Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V92_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V92_END;v++)if(at.get(v).has(name)&&!at.get(V92_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const STAGE_C_FIELDS={personal_rated_candidate:['unified_proof_json','scheme','source_retry_at','evidence_due','pending_evidence_json','retry_of','retried_at','reasons_json'],personal_diary_identity:['intent_tmdb','evidence_due','pending_evidence_json','admission_envelope_json','lid_proof_digest']};
const STAGE_C_COLUMNS=Object.values(STAGE_C_FIELDS).reduce((sum,names)=>sum+names.length,0);
async function familyFactV92(binding){
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 let columns=0;
 for(const [table,names] of Object.entries(STAGE_C_FIELDS))columns+=await count("SELECT COUNT(*) AS n FROM pragma_table_info('"+table+"') WHERE name IN ("+names.map(name=>"'"+name+"'").join(',')+')');
 return {columns,candidateRows:await count('SELECT COUNT(*) AS n FROM personal_rated_candidate'),diaryRows:await count('SELECT COUNT(*) AS n FROM personal_diary_identity')};
}
async function windowFactsV92(binding){
 const family=await acceptanceProbe(()=>familyFactV92(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// The delivered Stage C route may write the new fields as soon as they exist, so the landed shape does not demand empty ones; the operator itself writes no row.
function predecessorShapeV92(family){return !!family&&family.columns===0&&Number.isInteger(family.candidateRows)&&Number.isInteger(family.diaryRows);}
function landedShapeV92(family){return !!family&&family.columns===STAGE_C_COLUMNS&&Number.isInteger(family.candidateRows)&&Number.isInteger(family.diaryRows);}
function preservedProblemsV92(before,after){
 const b=before.windowFacts&&before.windowFacts.family,a=after&&after.windowFacts&&after.windowFacts.family;
 if(!b||!a)return ['family_unreadable'];
 // No runtime path deletes a candidate row. A Diary identity entry is legitimately deleted when it resolves, so its count is recorded and not judged.
 return a.candidateRows<b.candidateRows?['candidate_rows_lost']:[];
}
export function classifyV92(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV92(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV92(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV92(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV92(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V92_BASE||version>V92_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V92_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV92(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:93};
}
export async function readV92(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV92(state,{root});
 state.windowFacts=await windowFactsV92(binding,state);
 return state;
}
const imageOfV92=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v92View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v92',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV92(state)}:null;
export const v92ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V92_REFERENCE_FILE)));
export async function executeV92(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v92';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV92(binding,{root});
 const digest=v92ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V92_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V92_END).sort();
  return {operation:'status',window:'v92',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v92ReferenceSha256(root),filesPinned:pins,
   files:V92_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v92View(current),
   plan:{93:{remaining:current.schemaVersion===null?null:current.schemaVersion<93?[93]:[],...decideV92(current,{through:93})}},
   externalValidity:'Structural landing is version 93, one contract row, a verified chain and the thirteen nullable Stage C columns. One atomic DDL batch, no row written, no backfill. The delivered Stage C route may fill the fields from then on. Number assignment is not an apply GO. 0092 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V92_MANIFEST[0];
 const verdict=decideV92(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v92',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v92View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v92View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before93:mark};}
 const fresh=await readV92(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v92View(fresh),beforeImage:imageOfV92(current)});
 const again=decideV92(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v92View(fresh),beforeImage:imageOfV92(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV92(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v92View(fresh),beforeImage:imageOfV92(current)});
 current=fresh;
 ctx.beforeImage=imageOfV92(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v92View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v92',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v92View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV92(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV92(current,after,item));
 }
 let after=null;
 try{after=await readV92(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV92(current,after,item));
}


// ---- AIR-1015: one-file window v93 -> v94 (0094 Monitor control state). Same operator, not a second one.
// Number 0094 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
export const V93_BASE=93;
export const V93_END=94;
export const V93_TARGETS=[94];
export const V93_REFERENCE_FILE='scripts/d1-migration-window-v93-reference.json';
export const V93_MANIFEST=[
 step(94,'monitor_control_state','375f9d041e8f795f3c2a01a90196128349814a53','33b5d0edd42dad710635e1c1f67bd11b2b979b06bea2ea5bbcb6922a0427dc7e','AIR-1015'),
];
export const v93ManifestText=(root=ROOT)=>V93_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv93-reference '+sha256(fs.readFileSync(path.join(root,V93_REFERENCE_FILE)))+'\n';
export const v93ManifestSha256=(root=ROOT)=>sha256(v93ManifestText(root));
const v93Cache=new Map();
export function loadV93Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V93_REFERENCE_FILE)),key=sha256(bytes);
 if(v93Cache.has(key))return v93Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v93'||data.baseVersion!==V93_BASE||data.endVersion!==V93_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V93_BASE||entry.toVersion!==V93_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V93_BASE,current);
 for(let version=V93_BASE+1;version<=V93_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v93Cache.set(key,loaded);
 return loaded;
}
export function chainReportV93(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V93_BASE||version>V93_END)return empty;
 const {at,transient:transientNames}=loadV93Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V93_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V93_END;v++)if(at.get(v).has(name)&&!at.get(V93_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const MONITOR_TABLES="'monitor_control', 'monitor_incident'";
async function familyFactV93(binding){
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 const objects=await count('SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('+MONITOR_TABLES+')');
 if(objects!==2)return {objects,controlRows:null,incidentRows:null};
 return {objects,controlRows:await count('SELECT COUNT(*) AS n FROM monitor_control'),incidentRows:await count('SELECT COUNT(*) AS n FROM monitor_incident')};
}
async function windowFactsV93(binding){
 const family=await acceptanceProbe(()=>familyFactV93(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// Later runtime (N3) may write incident rows and update the control row, so the landed shape counts them and does not judge their content; the operator writes only the seed row.
function predecessorShapeV93(family){return !!family&&family.objects===0;}
function landedShapeV93(family){return !!family&&family.objects===2&&family.controlRows===1&&Number.isInteger(family.incidentRows);}
// The file touches no existing object or row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV93(){return [];}
export function classifyV93(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV93(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV93(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV93(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV93(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V93_BASE||version>V93_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V93_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV93(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:94};
}
export async function readV93(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV93(state,{root});
 state.windowFacts=await windowFactsV93(binding,state);
 return state;
}
const imageOfV93=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v93View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v93',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV93(state)}:null;
export const v93ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V93_REFERENCE_FILE)));
export async function executeV93(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v93';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV93(binding,{root});
 const digest=v93ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V93_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V93_END).sort();
  return {operation:'status',window:'v93',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v93ReferenceSha256(root),filesPinned:pins,
   files:V93_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v93View(current),
   plan:{94:{remaining:current.schemaVersion===null?null:current.schemaVersion<94?[94]:[],...decideV93(current,{through:94})}},
   externalValidity:'Structural landing is version 94, one contract row, a verified chain, the tables monitor_control and monitor_incident and the one seeded control row. One atomic batch; no existing object or row is touched. No runtime reads or writes the tables yet. Number assignment is not an apply GO. 0093 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V93_MANIFEST[0];
 const verdict=decideV93(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v93',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v93View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v93View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before94:mark};}
 const fresh=await readV93(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v93View(fresh),beforeImage:imageOfV93(current)});
 const again=decideV93(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v93View(fresh),beforeImage:imageOfV93(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV93(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v93View(fresh),beforeImage:imageOfV93(current)});
 current=fresh;
 ctx.beforeImage=imageOfV93(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v93View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v93',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v93View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV93(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV93(current,after,item));
 }
 let after=null;
 try{after=await readV93(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV93(current,after,item));
}

// ---- AIR-1047: one-file window v94 -> v95 (0095 film anticipation). Same operator, not a second one.
// Number 0095 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
export const V94_BASE=94;
export const V94_END=95;
export const V94_TARGETS=[95];
export const V94_REFERENCE_FILE='scripts/d1-migration-window-v94-reference.json';
export const V94_MANIFEST=[
 step(95,'film_anticipation','572d1a0e30e002b8cfabad8b52e6379ce8772e7a','ec19bec3b04375850609a780d61389ee53b7d006957681b6d5ca439969b27e51','AIR-1047'),
];
export const v94ManifestText=(root=ROOT)=>V94_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv94-reference '+sha256(fs.readFileSync(path.join(root,V94_REFERENCE_FILE)))+'\n';
export const v94ManifestSha256=(root=ROOT)=>sha256(v94ManifestText(root));
const v94Cache=new Map();
export function loadV94Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V94_REFERENCE_FILE)),key=sha256(bytes);
 if(v94Cache.has(key))return v94Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v94'||data.baseVersion!==V94_BASE||data.endVersion!==V94_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V94_BASE||entry.toVersion!==V94_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V94_BASE,current);
 for(let version=V94_BASE+1;version<=V94_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v94Cache.set(key,loaded);
 return loaded;
}
export function chainReportV94(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V94_BASE||version>V94_END)return empty;
 const {at,transient:transientNames}=loadV94Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V94_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V94_END;v++)if(at.get(v).has(name)&&!at.get(V94_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV94(binding){
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 const objects=await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'film_anticipation'");
 if(objects!==1)return {objects,rows:null};
 return {objects,rows:await count('SELECT COUNT(*) AS n FROM film_anticipation')};
}
async function windowFactsV94(binding){
 const family=await acceptanceProbe(()=>familyFactV94(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// The runtime writes rows after the apply, so the landed shape counts them and does not judge their content; the operator writes none.
function predecessorShapeV94(family){return !!family&&family.objects===0;}
function landedShapeV94(family){return !!family&&family.objects===1&&Number.isInteger(family.rows);}
// The file touches no existing object or row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV94(){return [];}
export function classifyV94(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV94(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV94(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV94(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV94(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V94_BASE||version>V94_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V94_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV94(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:95};
}
export async function readV94(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV94(state,{root});
 state.windowFacts=await windowFactsV94(binding,state);
 return state;
}
const imageOfV94=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v94View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v94',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV94(state)}:null;
export const v94ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V94_REFERENCE_FILE)));
export async function executeV94(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v94';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV94(binding,{root});
 const digest=v94ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V94_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V94_END).sort();
  return {operation:'status',window:'v94',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v94ReferenceSha256(root),filesPinned:pins,
   files:V94_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v94View(current),
   plan:{95:{remaining:current.schemaVersion===null?null:current.schemaVersion<95?[95]:[],...decideV94(current,{through:95})}},
   externalValidity:'Structural landing is version 95, one contract row, a verified chain and the table film_anticipation. One atomic batch; no existing object or row is touched. Number assignment is not an apply GO. 0094 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V94_MANIFEST[0];
 const verdict=decideV94(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v94',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v94View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v94View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before95:mark};}
 const fresh=await readV94(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v94View(fresh),beforeImage:imageOfV94(current)});
 const again=decideV94(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v94View(fresh),beforeImage:imageOfV94(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV94(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v94View(fresh),beforeImage:imageOfV94(current)});
 current=fresh;
 ctx.beforeImage=imageOfV94(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v94View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v94',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v94View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV94(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV94(current,after,item));
 }
 let after=null;
 try{after=await readV94(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV94(current,after,item));
}

// ---- AIR-1035: one-file window v95 -> v96 (0096 film.personal_updated_at). Same operator, not a second one.
// Number 0096 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
export const V95_BASE=95;
export const V95_END=96;
export const V95_TARGETS=[96];
export const V95_REFERENCE_FILE='scripts/d1-migration-window-v95-reference.json';
export const V95_MANIFEST=[
 step(96,'film_recent_changes','c1aba322b0a8d3f103e81434e4077417ee72d88c','5d494330296a897061184ab299cb873ee9cdc2e0cf17834dc28d3f707f24ee36','AIR-1035'),
];
export const v95ManifestText=(root=ROOT)=>V95_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv95-reference '+sha256(fs.readFileSync(path.join(root,V95_REFERENCE_FILE)))+'\n';
export const v95ManifestSha256=(root=ROOT)=>sha256(v95ManifestText(root));
const v95Cache=new Map();
export function loadV95Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V95_REFERENCE_FILE)),key=sha256(bytes);
 if(v95Cache.has(key))return v95Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v95'||data.baseVersion!==V95_BASE||data.endVersion!==V95_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V95_BASE||entry.toVersion!==V95_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V95_BASE,current);
 for(let version=V95_BASE+1;version<=V95_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v95Cache.set(key,loaded);
 return loaded;
}
export function chainReportV95(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V95_BASE||version>V95_END)return empty;
 const {at,transient:transientNames}=loadV95Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V95_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V95_END;v++)if(at.get(v).has(name)&&!at.get(V95_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV95(binding){
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 const column=await count("SELECT COUNT(*) AS n FROM pragma_table_info('film') WHERE name = 'personal_updated_at'");
 const objects=column+await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'film_personal_updated'");
 if(column!==1)return {objects,rows:null};
 return {objects,rows:await count('SELECT COUNT(*) AS n FROM film WHERE personal_updated_at IS NOT NULL')};
}
async function windowFactsV95(binding){
 const family=await acceptanceProbe(()=>familyFactV95(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// The runtime writes rows after the apply, so the landed shape counts them and does not judge their content; the operator writes none.
function predecessorShapeV95(family){return !!family&&family.objects===0;}
function landedShapeV95(family){return !!family&&family.objects===2&&Number.isInteger(family.rows);}
// The file writes no row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV95(){return [];}
export function classifyV95(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV95(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV95(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV95(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV95(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V95_BASE||version>V95_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V95_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV95(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:96};
}
export async function readV95(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV95(state,{root});
 state.windowFacts=await windowFactsV95(binding,state);
 return state;
}
const imageOfV95=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v95View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v95',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV95(state)}:null;
export const v95ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V95_REFERENCE_FILE)));
export async function executeV95(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v95';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV95(binding,{root});
 const digest=v95ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V95_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V95_END).sort();
  return {operation:'status',window:'v95',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v95ReferenceSha256(root),filesPinned:pins,
   files:V95_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v95View(current),
   plan:{96:{remaining:current.schemaVersion===null?null:current.schemaVersion<96?[96]:[],...decideV95(current,{through:96})}},
   externalValidity:'Structural landing is version 96, one contract row, a verified chain and the column film.personal_updated_at with its index. One atomic batch; no existing row is written. Number assignment is not an apply GO. 0094 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V95_MANIFEST[0];
 const verdict=decideV95(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v95',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v95View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v95View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before95:mark};}
 const fresh=await readV95(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v95View(fresh),beforeImage:imageOfV95(current)});
 const again=decideV95(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v95View(fresh),beforeImage:imageOfV95(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV95(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v95View(fresh),beforeImage:imageOfV95(current)});
 current=fresh;
 ctx.beforeImage=imageOfV95(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v95View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v95',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v95View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV95(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV95(current,after,item));
 }
 let after=null;
 try{after=await readV95(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV95(current,after,item));
}

// ---- AIR-1057: one-file window v96 -> v97 (0097 Discovery archive head columns). Same operator, not a second one.
// Number 0097 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
export const V96_BASE=96;
export const V96_END=97;
export const V96_TARGETS=[97];
export const V96_REFERENCE_FILE='scripts/d1-migration-window-v96-reference.json';
export const V96_MANIFEST=[
 step(97,'discovery_archive_head','8f45e2740a839ccf31cd543afc4ba7efd242d11e','22a11ffc0ac2a015036d6dbc06dca484bd836a363e8964816c8041b490446204','AIR-1057'),
];
export const v96ManifestText=(root=ROOT)=>V96_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv96-reference '+sha256(fs.readFileSync(path.join(root,V96_REFERENCE_FILE)))+'\n';
export const v96ManifestSha256=(root=ROOT)=>sha256(v96ManifestText(root));
const v96Cache=new Map();
export function loadV96Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V96_REFERENCE_FILE)),key=sha256(bytes);
 if(v96Cache.has(key))return v96Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v96'||data.baseVersion!==V96_BASE||data.endVersion!==V96_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V96_BASE||entry.toVersion!==V96_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V96_BASE,current);
 for(let version=V96_BASE+1;version<=V96_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v96Cache.set(key,loaded);
 return loaded;
}
export function chainReportV96(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V96_BASE||version>V96_END)return empty;
 const {at,transient:transientNames}=loadV96Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V96_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V96_END;v++)if(at.get(v).has(name)&&!at.get(V96_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const ARCHIVE_HEAD_COLUMNS="'archive_head_state', 'archive_manifest_id', 'archive_manifest_sha256', 'archive_revision'";
async function familyFactV96(binding){
 const count=async sql=>(await factOf(binding,sql,'n')).n;
 const objects=await count("SELECT COUNT(*) AS n FROM pragma_table_info('discovery_authority') WHERE name IN ("+ARCHIVE_HEAD_COLUMNS+')');
 if(objects!==4)return {objects,rows:null};
 return {objects,rows:await count("SELECT COUNT(*) AS n FROM discovery_authority WHERE archive_head_state <> 'r2'")};
}
async function windowFactsV96(binding){
 const family=await acceptanceProbe(()=>familyFactV96(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
// A later cutover moves the head off R2, so the landed shape counts such rows and does not judge them; the operator writes no value.
function predecessorShapeV96(family){return !!family&&family.objects===0;}
function landedShapeV96(family){return !!family&&family.objects===4&&Number.isInteger(family.rows);}
// The file writes no value, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV96(){return [];}
export function classifyV96(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV96(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV96(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV96(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV96(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V96_BASE||version>V96_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V96_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV96(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:97};
}
export async function readV96(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV96(state,{root});
 state.windowFacts=await windowFactsV96(binding,state);
 return state;
}
const imageOfV96=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v96View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v96',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV96(state)}:null;
export const v96ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V96_REFERENCE_FILE)));
export async function executeV96(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v96';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV96(binding,{root});
 const digest=v96ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V96_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V96_END).sort();
  return {operation:'status',window:'v96',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v96ReferenceSha256(root),filesPinned:pins,
   files:V96_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v96View(current),
   plan:{97:{remaining:current.schemaVersion===null?null:current.schemaVersion<97?[97]:[],...decideV96(current,{through:97})}},
   externalValidity:'Structural landing is version 97, one contract row, a verified chain and the four archive head columns of discovery_authority. One atomic batch; no existing value is written and the authority stays R2. Number assignment is not an apply GO. 0096 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V96_MANIFEST[0];
 const verdict=decideV96(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v96',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v96View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v96View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before96:mark};}
 const fresh=await readV96(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v96View(fresh),beforeImage:imageOfV96(current)});
 const again=decideV96(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v96View(fresh),beforeImage:imageOfV96(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV96(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v96View(fresh),beforeImage:imageOfV96(current)});
 current=fresh;
 ctx.beforeImage=imageOfV96(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v96View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v96',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v96View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV96(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV96(current,after,item));
 }
 let after=null;
 try{after=await readV96(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV96(current,after,item));
}

// ---- AIR-946: one-file window v97 -> v98 (0098 person_key_claim person_id index). Same operator, not a second one.
// Number 0098 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
export const V97_BASE=97;
export const V97_END=98;
export const V97_TARGETS=[98];
export const V97_REFERENCE_FILE='scripts/d1-migration-window-v97-reference.json';
export const V97_MANIFEST=[
 step(98,'person_key_claim_by_person','a1cf0ecae610fc09657d35d4823be5765078a53e','2b63f1be009ead3f1ef3a13928a6427e7409c537aa6b057bef371e179fcb5ee8','AIR-946'),
];
export const v97ManifestText=(root=ROOT)=>V97_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv97-reference '+sha256(fs.readFileSync(path.join(root,V97_REFERENCE_FILE)))+'\n';
export const v97ManifestSha256=(root=ROOT)=>sha256(v97ManifestText(root));
const v97Cache=new Map();
export function loadV97Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V97_REFERENCE_FILE)),key=sha256(bytes);
 if(v97Cache.has(key))return v97Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v97'||data.baseVersion!==V97_BASE||data.endVersion!==V97_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V97_BASE||entry.toVersion!==V97_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V97_BASE,current);
 for(let version=V97_BASE+1;version<=V97_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v97Cache.set(key,loaded);
 return loaded;
}
export function chainReportV97(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V97_BASE||version>V97_END)return empty;
 const {at,transient:transientNames}=loadV97Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V97_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V97_END;v++)if(at.get(v).has(name)&&!at.get(V97_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV97(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'person_key_claim_by_person' AND tbl_name = 'person_key_claim'",'n')).n};
}
async function windowFactsV97(binding){
 const family=await acceptanceProbe(()=>familyFactV97(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV97(family){return !!family&&family.objects===0;}
function landedShapeV97(family){return !!family&&family.objects===1;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV97(){return [];}
export function classifyV97(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV97(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV97(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV97(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV97(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V97_BASE||version>V97_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V97_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV97(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:98};
}
export async function readV97(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV97(state,{root});
 state.windowFacts=await windowFactsV97(binding,state);
 return state;
}
const imageOfV97=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v97View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v97',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV97(state)}:null;
export const v97ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V97_REFERENCE_FILE)));
export async function executeV97(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v97';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV97(binding,{root});
 const digest=v97ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V97_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V97_END).sort();
  return {operation:'status',window:'v97',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v97ReferenceSha256(root),filesPinned:pins,
   files:V97_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v97View(current),
   plan:{98:{remaining:current.schemaVersion===null?null:current.schemaVersion<98?[98]:[],...decideV97(current,{through:98})}},
   externalValidity:'Structural landing is version 98, one contract row, a verified chain and the index person_key_claim_by_person. One atomic batch; no table row other than schema_contract is written. The index build reads and writes about one index row per claim. Number assignment is not an apply GO. 0097 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V97_MANIFEST[0];
 const verdict=decideV97(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v97',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v97View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v97View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before97:mark};}
 const fresh=await readV97(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v97View(fresh),beforeImage:imageOfV97(current)});
 const again=decideV97(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v97View(fresh),beforeImage:imageOfV97(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV97(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v97View(fresh),beforeImage:imageOfV97(current)});
 current=fresh;
 ctx.beforeImage=imageOfV97(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v97View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v97',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v97View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV97(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV97(current,after,item));
 }
 let after=null;
 try{after=await readV97(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV97(current,after,item));
}

// ---- AIR-1068: one-file window v98 -> v99 (0099 Notification Center stage 1 tables). Same operator, not a second one.
// Number 0099 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
export const V98_BASE=98;
export const V98_END=99;
export const V98_TARGETS=[99];
export const V98_REFERENCE_FILE='scripts/d1-migration-window-v98-reference.json';
export const V98_MANIFEST=[
 step(99,'notification_center','c687ce9dea4ac6f8fbc099c32ebb45378fb778cc','cef3cc2a260974677e889a82bde3bcbb5d5068d99deb0153931531af93af4761','AIR-1068'),
];
export const v98ManifestText=(root=ROOT)=>V98_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv98-reference '+sha256(fs.readFileSync(path.join(root,V98_REFERENCE_FILE)))+'\n';
export const v98ManifestSha256=(root=ROOT)=>sha256(v98ManifestText(root));
const v98Cache=new Map();
export function loadV98Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V98_REFERENCE_FILE)),key=sha256(bytes);
 if(v98Cache.has(key))return v98Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v98'||data.baseVersion!==V98_BASE||data.endVersion!==V98_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V98_BASE||entry.toVersion!==V98_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V98_BASE,current);
 for(let version=V98_BASE+1;version<=V98_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v98Cache.set(key,loaded);
 return loaded;
}
export function chainReportV98(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V98_BASE||version>V98_END)return empty;
 const {at,transient:transientNames}=loadV98Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V98_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V98_END;v++)if(at.get(v).has(name)&&!at.get(V98_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV98(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('film_show_episode','notification','notification_reason','notification_setting','notification_pass','notification_feed','notification_unread')",'n')).n};
}
async function windowFactsV98(binding){
 const family=await acceptanceProbe(()=>familyFactV98(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV98(family){return !!family&&family.objects===0;}
function landedShapeV98(family){return !!family&&family.objects===7;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV98(){return [];}
export function classifyV98(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV98(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV98(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV98(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV98(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V98_BASE||version>V98_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V98_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV98(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:99};
}
export async function readV98(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV98(state,{root});
 state.windowFacts=await windowFactsV98(binding,state);
 return state;
}
const imageOfV98=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v98View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v98',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV98(state)}:null;
export const v98ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V98_REFERENCE_FILE)));
export async function executeV98(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v98';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV98(binding,{root});
 const digest=v98ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V98_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V98_END).sort();
  return {operation:'status',window:'v98',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v98ReferenceSha256(root),filesPinned:pins,
   files:V98_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v98View(current),
   plan:{99:{remaining:current.schemaVersion===null?null:current.schemaVersion<99?[99]:[],...decideV98(current,{through:99})}},
   externalValidity:'Structural landing is version 99, one contract row, a verified chain and the five Notification Center tables with their two indexes. One atomic batch; no table row other than schema_contract is written, and the new tables are empty. Number assignment is not an apply GO. 0098 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V98_MANIFEST[0];
 const verdict=decideV98(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v98',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v98View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v98View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before98:mark};}
 const fresh=await readV98(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v98View(fresh),beforeImage:imageOfV98(current)});
 const again=decideV98(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v98View(fresh),beforeImage:imageOfV98(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV98(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v98View(fresh),beforeImage:imageOfV98(current)});
 current=fresh;
 ctx.beforeImage=imageOfV98(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v98View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v98',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v98View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV98(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV98(current,after,item));
 }
 let after=null;
 try{after=await readV98(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV98(current,after,item));
}

// ---- AIR-946: one-file window v99 -> v100 (0100 catalog_enrichment_state occupancy index). Same operator, not a second one.
// Number 0100 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
export const V99_BASE=99;
export const V99_END=100;
export const V99_TARGETS=[100];
export const V99_REFERENCE_FILE='scripts/d1-migration-window-v99-reference.json';
export const V99_MANIFEST=[
 step(100,'catalog_enrichment_state_occupancy','160f479b01e7d1fba2fed17f63c3fb67bc7d9e14','3f47db0f21acfadfe806724c894d31ec3d66dfd96d01c2812e9b70cdff9102ee','AIR-946'),
];
export const v99ManifestText=(root=ROOT)=>V99_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv99-reference '+sha256(fs.readFileSync(path.join(root,V99_REFERENCE_FILE)))+'\n';
export const v99ManifestSha256=(root=ROOT)=>sha256(v99ManifestText(root));
const v99Cache=new Map();
export function loadV99Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V99_REFERENCE_FILE)),key=sha256(bytes);
 if(v99Cache.has(key))return v99Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v99'||data.baseVersion!==V99_BASE||data.endVersion!==V99_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V99_BASE||entry.toVersion!==V99_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V99_BASE,current);
 for(let version=V99_BASE+1;version<=V99_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v99Cache.set(key,loaded);
 return loaded;
}
export function chainReportV99(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V99_BASE||version>V99_END)return empty;
 const {at,transient:transientNames}=loadV99Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V99_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V99_END;v++)if(at.get(v).has(name)&&!at.get(V99_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV99(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'catalog_enrichment_state_occupancy' AND tbl_name = 'catalog_enrichment_state'",'n')).n};
}
async function windowFactsV99(binding){
 const family=await acceptanceProbe(()=>familyFactV99(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV99(family){return !!family&&family.objects===0;}
function landedShapeV99(family){return !!family&&family.objects===1;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV99(){return [];}
export function classifyV99(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV99(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV99(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV99(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV99(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V99_BASE||version>V99_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V99_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV99(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:100};
}
export async function readV99(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV99(state,{root});
 state.windowFacts=await windowFactsV99(binding,state);
 return state;
}
const imageOfV99=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v99View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v99',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV99(state)}:null;
export const v99ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V99_REFERENCE_FILE)));
export async function executeV99(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v99';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV99(binding,{root});
 const digest=v99ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V99_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V99_END).sort();
  return {operation:'status',window:'v99',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v99ReferenceSha256(root),filesPinned:pins,
   files:V99_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v99View(current),
   plan:{100:{remaining:current.schemaVersion===null?null:current.schemaVersion<100?[100]:[],...decideV99(current,{through:100})}},
   externalValidity:'Structural landing is version 100, one contract row, a verified chain and the index catalog_enrichment_state_occupancy. One atomic batch; no table row other than schema_contract is written. The index build reads every state row once and writes one index row per matching row. Number assignment is not an apply GO. 0099 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V99_MANIFEST[0];
 const verdict=decideV99(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v99',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v99View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v99View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before99:mark};}
 const fresh=await readV99(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v99View(fresh),beforeImage:imageOfV99(current)});
 const again=decideV99(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v99View(fresh),beforeImage:imageOfV99(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV99(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v99View(fresh),beforeImage:imageOfV99(current)});
 current=fresh;
 ctx.beforeImage=imageOfV99(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v99View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v99',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v99View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV99(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV99(current,after,item));
 }
 let after=null;
 try{after=await readV99(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV99(current,after,item));
}
// ---- AIR-1077: one-file window v100 -> v101 (0101 Letterboxd archive import storage). Same operator, not a second one.
// Number 0101 proposed; the owner assigns it with the numbered merge GO. Assignment is not an apply GO. Not applied.
export const V100_BASE=100;
export const V100_END=101;
export const V100_TARGETS=[101];
export const V100_REFERENCE_FILE='scripts/d1-migration-window-v100-reference.json';
export const V100_MANIFEST=[
 step(101,'letterboxd_archive_import','f485532c89b5b58e4219208ab0a28b487a3990eb','4aef4b2b173e81a7a760653279fba58f40e6e3dfea73b4e0820146964063ce5d','AIR-1077'),
];
export const v100ManifestText=(root=ROOT)=>V100_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv100-reference '+sha256(fs.readFileSync(path.join(root,V100_REFERENCE_FILE)))+'\n';
export const v100ManifestSha256=(root=ROOT)=>sha256(v100ManifestText(root));
const v100Cache=new Map();
export function loadV100Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V100_REFERENCE_FILE)),key=sha256(bytes);
 if(v100Cache.has(key))return v100Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v100'||data.baseVersion!==V100_BASE||data.endVersion!==V100_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V100_BASE||entry.toVersion!==V100_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V100_BASE,current);
 for(let version=V100_BASE+1;version<=V100_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v100Cache.set(key,loaded);
 return loaded;
}
export function chainReportV100(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V100_BASE||version>V100_END)return empty;
 const {at,transient:transientNames}=loadV100Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V100_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V100_END;v++)if(at.get(v).has(name)&&!at.get(V100_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV100(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('letterboxd_import_job','letterboxd_import_film','letterboxd_import_unrecognised','letterboxd_film_code','letterboxd_import_watermark','letterboxd_import_job_active','letterboxd_import_film_pending')",'n')).n};
}
async function windowFactsV100(binding){
 const family=await acceptanceProbe(()=>familyFactV100(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV100(family){return !!family&&family.objects===0;}
function landedShapeV100(family){return !!family&&family.objects===7;}
// The file writes only its own seed row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV100(){return [];}
export function classifyV100(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV100(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV100(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV100(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV100(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V100_BASE||version>V100_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V100_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV100(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:101};
}
export async function readV100(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV100(state,{root});
 state.windowFacts=await windowFactsV100(binding,state);
 return state;
}
const imageOfV100=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v100View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v100',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV100(state)}:null;
export const v100ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V100_REFERENCE_FILE)));
export async function executeV100(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v100';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV100(binding,{root});
 const digest=v100ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V100_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V100_END).sort();
  return {operation:'status',window:'v100',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v100ReferenceSha256(root),filesPinned:pins,
   files:V100_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v100View(current),
   plan:{101:{remaining:current.schemaVersion===null?null:current.schemaVersion<101?[101]:[],...decideV100(current,{through:101})}},
   externalValidity:'Structural landing is version 101, one contract row, a verified chain and the five archive import tables with their two indexes. One atomic batch; besides schema_contract one row is written, the last imported archive time, and the other new tables are empty. Number assignment is not an apply GO. 0100 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V100_MANIFEST[0];
 const verdict=decideV100(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v100',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v100View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v100View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before99:mark};}
 const fresh=await readV100(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v100View(fresh),beforeImage:imageOfV100(current)});
 const again=decideV100(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v100View(fresh),beforeImage:imageOfV100(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV100(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v100View(fresh),beforeImage:imageOfV100(current)});
 current=fresh;
 ctx.beforeImage=imageOfV100(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v100View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v100',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v100View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV100(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV100(current,after,item));
 }
 let after=null;
 try{after=await readV100(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV100(current,after,item));
}

// ---- AIR-1096: one-file window v101 -> v102 (0102 owner favourite channels). Same operator, not a second one.
// Number 0102 assigned by the owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
export const V101_BASE=101;
export const V101_END=102;
export const V101_TARGETS=[102];
export const V101_REFERENCE_FILE='scripts/d1-migration-window-v101-reference.json';
export const V101_MANIFEST=[
 step(102,'channel_favourite','efb06d269df2ae1be1f063264578795e8134c44e','4c29bf67c68e1c61a4cbd11bc1ea83c291305db75add12bbfad8cdfa7811e375','AIR-1096'),
];
export const v101ManifestText=(root=ROOT)=>V101_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv101-reference '+sha256(fs.readFileSync(path.join(root,V101_REFERENCE_FILE)))+'\n';
export const v101ManifestSha256=(root=ROOT)=>sha256(v101ManifestText(root));
const v101Cache=new Map();
export function loadV101Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V101_REFERENCE_FILE)),key=sha256(bytes);
 if(v101Cache.has(key))return v101Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v101'||data.baseVersion!==V101_BASE||data.endVersion!==V101_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V101_BASE||entry.toVersion!==V101_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V101_BASE,current);
 for(let version=V101_BASE+1;version<=V101_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v101Cache.set(key,loaded);
 return loaded;
}
export function chainReportV101(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V101_BASE||version>V101_END)return empty;
 const {at,transient:transientNames}=loadV101Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V101_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V101_END;v++)if(at.get(v).has(name)&&!at.get(V101_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV101(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='channel_favourite'",'n')).n};
}
async function windowFactsV101(binding){
 const family=await acceptanceProbe(()=>familyFactV101(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV101(family){return !!family&&family.objects===0;}
function landedShapeV101(family){return !!family&&family.objects===1;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV101(){return [];}
export function classifyV101(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV101(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV101(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV101(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV101(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V101_BASE||version>V101_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V101_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV101(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:102};
}
export async function readV101(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV101(state,{root});
 state.windowFacts=await windowFactsV101(binding,state);
 return state;
}
const imageOfV101=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v101View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v101',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV101(state)}:null;
export const v101ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V101_REFERENCE_FILE)));
export async function executeV101(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v101';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV101(binding,{root});
 const digest=v101ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V101_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V101_END).sort();
  return {operation:'status',window:'v101',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v101ReferenceSha256(root),filesPinned:pins,
   files:V101_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v101View(current),
   plan:{102:{remaining:current.schemaVersion===null?null:current.schemaVersion<102?[102]:[],...decideV101(current,{through:102})}},
   externalValidity:'Structural landing is version 102, one contract row, a verified chain and the empty channel_favourite table. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0101 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V101_MANIFEST[0];
 const verdict=decideV101(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v101',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v101View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v101View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before101:mark};}
 const fresh=await readV101(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v101View(fresh),beforeImage:imageOfV101(current)});
 const again=decideV101(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v101View(fresh),beforeImage:imageOfV101(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV101(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v101View(fresh),beforeImage:imageOfV101(current)});
 current=fresh;
 ctx.beforeImage=imageOfV101(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v101View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v101',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v101View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV101(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV101(current,after,item));
 }
 let after=null;
 try{after=await readV101(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV101(current,after,item));
}

// ---- AIR-1040: one-file window v102 -> v103 (0103 retires the empty ratings_view and ratings_document). Same operator, not a second one.
// Number 0103 assigned by the owner on 24 Dec 2026. Assignment is not an apply GO. Not applied. Destructive: the SQL and the operator both refuse a table with a row.
export const V102_BASE=102;
export const V102_END=103;
export const V102_TARGETS=[103];
export const V102_REFERENCE_FILE='scripts/d1-migration-window-v102-reference.json';
export const V102_MANIFEST=[
 step(103,'retire_ratings_document_view','3ad26a134a4c4555f09fef79613880a5a165ffb7','68f0a19a1947fc4cd12ada8c8328a469eb5cf497cc12462196e9dec29f4ee856','AIR-1040'),
];
export const v102ManifestText=(root=ROOT)=>V102_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv102-reference '+sha256(fs.readFileSync(path.join(root,V102_REFERENCE_FILE)))+'\n';
export const v102ManifestSha256=(root=ROOT)=>sha256(v102ManifestText(root));
const v102Cache=new Map();
export function loadV102Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V102_REFERENCE_FILE)),key=sha256(bytes);
 if(v102Cache.has(key))return v102Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v102'||data.baseVersion!==V102_BASE||data.endVersion!==V102_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V102_BASE||entry.toVersion!==V102_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V102_BASE,current);
 for(let version=V102_BASE+1;version<=V102_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v102Cache.set(key,loaded);
 return loaded;
}
export function chainReportV102(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V102_BASE||version>V102_END)return empty;
 const {at,transient:transientNames}=loadV102Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V102_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V102_END;v++)if(at.get(v).has(name)&&!at.get(V102_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV102(binding){
 const objects=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('ratings_view','ratings_document','ratings_view_fact_key')",'n')).n;
 // Row counts only while both tables exist; after the drop they are not readable and are reported as null.
 const tables=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('ratings_view','ratings_document')",'n')).n;
 const rows=tables===2?(await factOf(binding,'SELECT (SELECT COUNT(*) FROM ratings_view)+(SELECT COUNT(*) FROM ratings_document) AS n','n')).n:null;
 return {objects,rows};
}
async function windowFactsV102(binding){
 const family=await acceptanceProbe(()=>familyFactV102(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV102(family){return !!family&&family.objects===3&&family.rows===0;}
function landedShapeV102(family){return !!family&&family.objects===0;}
// The file drops empty tables and writes no other table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV102(){return [];}
export function classifyV102(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV102(family);
 // Not landed: every object is still there. A row that arrived after the preflight (which the SQL guard refuses) does not make the outcome unknown.
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&family?.objects===3;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV102(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV102(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V102_BASE||version>V102_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V102_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(facts.family.rows>0)return {decision:'tables_not_empty'};
 if(!predecessorShapeV102(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:103};
}
export async function readV102(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV102(state,{root});
 state.windowFacts=await windowFactsV102(binding,state);
 return state;
}
const imageOfV102=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v102View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v102',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV102(state)}:null;
export const v102ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V102_REFERENCE_FILE)));
export async function executeV102(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v102';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV102(binding,{root});
 const digest=v102ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V102_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V102_END).sort();
  return {operation:'status',window:'v102',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v102ReferenceSha256(root),filesPinned:pins,
   files:V102_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v102View(current),
   plan:{103:{remaining:current.schemaVersion===null?null:current.schemaVersion<103?[103]:[],...decideV102(current,{through:103})}},
   externalValidity:'Structural landing is version 103, one contract row, a verified chain and no ratings_view, ratings_document or ratings_view_fact_key object. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0102 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V102_MANIFEST[0];
 const verdict=decideV102(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v102',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v102View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v102View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before102:mark};}
 const fresh=await readV102(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v102View(fresh),beforeImage:imageOfV102(current)});
 const again=decideV102(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v102View(fresh),beforeImage:imageOfV102(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV102(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v102View(fresh),beforeImage:imageOfV102(current)});
 current=fresh;
 ctx.beforeImage=imageOfV102(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v102View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v102',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v102View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV102(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV102(current,after,item));
 }
 let after=null;
 try{after=await readV102(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV102(current,after,item));
}


// ---- AIR-1065: one-file window v103 -> v104 (0104 retires the legacy projector tables and the `enrichment` row of projection_run). Same operator, not a second one.
// Number 0104 assigned by the owner on 24 Dec 2026. Assignment is not an apply GO. Not applied. Destructive. 0103 must already be applied.
export const V103_BASE=103;
export const V103_END=104;
export const V103_TARGETS=[104];
// The one data statement of the file, admitted exactly: the retired row of projection_run.
export const V103_ALLOWED=Object.freeze([/^DELETE FROM projection_run WHERE projection = 'enrichment'$/]);
export const V103_REFERENCE_FILE='scripts/d1-migration-window-v103-reference.json';
export const V103_MANIFEST=[
 step(104,'retire_legacy_projector_tables','3d1eefc1fbe29ab7939e97269f35f4af474b9208','cc67d32939b93c7846bf28f217f4026ad33a7ee2119b46859094b3d8cdcbaf01','AIR-1065'),
];
export const v103ManifestText=(root=ROOT)=>V103_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv103-reference '+sha256(fs.readFileSync(path.join(root,V103_REFERENCE_FILE)))+'\n';
export const v103ManifestSha256=(root=ROOT)=>sha256(v103ManifestText(root));
const v103Cache=new Map();
export function loadV103Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V103_REFERENCE_FILE)),key=sha256(bytes);
 if(v103Cache.has(key))return v103Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v103'||data.baseVersion!==V103_BASE||data.endVersion!==V103_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V103_BASE||entry.toVersion!==V103_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V103_BASE,current);
 for(let version=V103_BASE+1;version<=V103_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v103Cache.set(key,loaded);
 return loaded;
}
export function chainReportV103(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V103_BASE||version>V103_END)return empty;
 const {at,transient:transientNames}=loadV103Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V103_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V103_END;v++)if(at.get(v).has(name)&&!at.get(V103_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
const PROJECTOR_TABLES_V103="('projector_window','projection_state','projection_fence')";
async function familyFactV103(binding,{clock}){
 const tables=(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN "+PROJECTOR_TABLES_V103,'n')).n;
 // Rows are read only while all three tables exist; after the drop they are reported as null.
 let stateRows=null,fenceRows=null,windowOpen=null;
 if(tables===3){
  stateRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM projection_state','n')).n;
  fenceRows=(await factOf(binding,'SELECT COUNT(*) AS n FROM projection_fence','n')).n;
  const now=clock();
  windowOpen=(await factOf(binding,"SELECT COUNT(*) AS n FROM projector_window WHERE state <> 'idle' AND expires_at > "+now,'n')).n;
 }
 const runs=(await rowsOf(binding,'SELECT projection, lease_id, lease_until FROM projection_run'));
 const enrichment=runs.filter(row=>row.projection==='enrichment');
 const enrichmentLeaseLive=enrichment.filter(row=>row.lease_id!==null&&!(Date.parse(row.lease_until)<=clock())).length;
 // The live rows of the other projections: their names are what must survive. Their content is not compared, because their writers renew leases and summaries at any time.
 const kept=runs.map(row=>String(row.projection)).filter(name=>name!=='enrichment').sort();
 return {tables,stateRows,fenceRows,windowOpen,enrichmentRows:enrichment.length,enrichmentLeaseLive,keptProjections:kept,keptProjectionsDigest:sha256(stable(kept))};
}
async function windowFactsV103(binding,opts){
 const family=await acceptanceProbe(()=>familyFactV103(binding,opts));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV103(family){return !!family&&family.tables===3;}
function landedShapeV103(family){return !!family&&family.tables===0&&family.enrichmentRows===0;}
// Every projection_run row other than `enrichment` that existed before must still exist. A new one may appear (a producer's first run).
function preservedProblemsV103(before,after){
 const was=before.windowFacts?.family,now=after.windowFacts?.family;
 if(!was||!now)return ['projection_run_unreadable'];
 return was.keptProjections.every(name=>now.keptProjections.includes(name))?[]:['projection_run_row_missing'];
}
export function classifyV103(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV103(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&family?.tables===3;
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV103(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV103(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V103_BASE||version>V103_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V103_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV103(facts.family))return {decision:'partial_schema'};
 if(facts.family.windowOpen>0)return {decision:'projector_window_open'};
 if(facts.family.fenceRows>0)return {decision:'projection_fence_not_empty'};
 if(facts.family.enrichmentLeaseLive>0)return {decision:'enrichment_lease_held'};
 return {decision:'apply',next:104};
}
export async function readV103(binding,{root=ROOT,clock=Date.now}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV103(state,{root});
 state.windowFacts=await windowFactsV103(binding,{clock});
 return state;
}
const imageOfV103=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v103View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v103',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV103(state)}:null;
export const v103ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V103_REFERENCE_FILE)));
export async function executeV103(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v103';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV103(binding,{root,clock});
 const digest=v103ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V103_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V103_END).sort();
  return {operation:'status',window:'v103',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v103ReferenceSha256(root),filesPinned:pins,
   files:V103_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v103View(current),
   plan:{104:{remaining:current.schemaVersion===null?null:current.schemaVersion<104?[104]:[],...decideV103(current,{through:104})}},
   externalValidity:'Structural landing is version 104, one contract row, a verified chain, none of projector_window, projection_state or projection_fence and no enrichment row in projection_run; every other projection_run row that existed stays (compared by name, not content). One atomic batch. Not observable here: that the serving Worker contains AIR-1063 and AIR-1064 and that no Workflow instance of older code is running. Number assignment is not an apply GO. 0103 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V103_MANIFEST[0];
 const verdict=decideV103(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v103',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v103View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v103View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root),V103_ALLOWED).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before103:mark};}
 const fresh=await readV103(binding,{root,clock});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v103View(fresh),beforeImage:imageOfV103(current)});
 const again=decideV103(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v103View(fresh),beforeImage:imageOfV103(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV103(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v103View(fresh),beforeImage:imageOfV103(current)});
 current=fresh;
 ctx.beforeImage=imageOfV103(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v103View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v103',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v103View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV103(binding,{root,clock});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV103(current,after,item));
 }
 let after=null;
 try{after=await readV103(binding,{root,clock});}catch{after=null;}
 return finish(after,'ok',classifyV103(current,after,item));
}

// ---- AIR-1134: one-file window v104 -> v105 (0105 person subscriptions). Same operator, not a second one.
// Number 0105 assigned by the owner on 24 Dec 2026. Assignment is not an apply GO. Not applied. 0104 must already be applied.
export const V104_BASE=104;
export const V104_END=105;
export const V104_TARGETS=[105];
export const V104_REFERENCE_FILE='scripts/d1-migration-window-v104-reference.json';
export const V104_MANIFEST=[
 step(105,'person_subscription','24e802ed619e4a6a0b66185c942f489263c9c991','c15d00e8819b809234aec5b943c61eb16f092c408d78a9f33efd3f8428681a22','AIR-1134'),
];
export const v104ManifestText=(root=ROOT)=>V104_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv104-reference '+sha256(fs.readFileSync(path.join(root,V104_REFERENCE_FILE)))+'\n';
export const v104ManifestSha256=(root=ROOT)=>sha256(v104ManifestText(root));
const v104Cache=new Map();
export function loadV104Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V104_REFERENCE_FILE)),key=sha256(bytes);
 if(v104Cache.has(key))return v104Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v104'||data.baseVersion!==V104_BASE||data.endVersion!==V104_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V104_BASE||entry.toVersion!==V104_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V104_BASE,current);
 for(let version=V104_BASE+1;version<=V104_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v104Cache.set(key,loaded);
 return loaded;
}
export function chainReportV104(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V104_BASE||version>V104_END)return empty;
 const {at,transient:transientNames}=loadV104Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V104_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V104_END;v++)if(at.get(v).has(name)&&!at.get(V104_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV104(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='person_subscription'",'n')).n};
}
async function windowFactsV104(binding){
 const family=await acceptanceProbe(()=>familyFactV104(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV104(family){return !!family&&family.objects===0;}
function landedShapeV104(family){return !!family&&family.objects===1;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV104(){return [];}
export function classifyV104(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV104(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV104(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV104(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV104(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V104_BASE||version>V104_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V104_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV104(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:105};
}
export async function readV104(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV104(state,{root});
 state.windowFacts=await windowFactsV104(binding,state);
 return state;
}
const imageOfV104=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v104View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v104',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV104(state)}:null;
export const v104ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V104_REFERENCE_FILE)));
export async function executeV104(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v104';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV104(binding,{root});
 const digest=v104ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V104_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V104_END).sort();
  return {operation:'status',window:'v104',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v104ReferenceSha256(root),filesPinned:pins,
   files:V104_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v104View(current),
   plan:{105:{remaining:current.schemaVersion===null?null:current.schemaVersion<105?[105]:[],...decideV104(current,{through:105})}},
   externalValidity:'Structural landing is version 105, one contract row, a verified chain and the empty person_subscription table. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0104 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V104_MANIFEST[0];
 const verdict=decideV104(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v104',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v104View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v104View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before104:mark};}
 const fresh=await readV104(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v104View(fresh),beforeImage:imageOfV104(current)});
 const again=decideV104(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v104View(fresh),beforeImage:imageOfV104(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV104(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v104View(fresh),beforeImage:imageOfV104(current)});
 current=fresh;
 ctx.beforeImage=imageOfV104(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v104View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v104',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v104View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV104(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV104(current,after,item));
 }
 let after=null;
 try{after=await readV104(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV104(current,after,item));
}

// ---- AIR-1132: one-file window v105 -> v106 (0106 airing history, ADR 0298). Same operator, not a second one.
// Number 0106 assigned by the owner on 25 Dec 2026. Assignment is not an apply GO. Not applied. 0105 must already be applied.
export const V105_BASE=105;
export const V105_END=106;
export const V105_TARGETS=[106];
export const V105_REFERENCE_FILE='scripts/d1-migration-window-v105-reference.json';
export const V105_MANIFEST=[
 step(106,'airing_history','8934594a7f15e4d2b02a03798f3cd3cf8f2fec41','bfd456200bd29dc249661ea8908f4775a94a88673b97128066032954a9c6c6ae','AIR-1132'),
];
export const v105ManifestText=(root=ROOT)=>V105_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv105-reference '+sha256(fs.readFileSync(path.join(root,V105_REFERENCE_FILE)))+'\n';
export const v105ManifestSha256=(root=ROOT)=>sha256(v105ManifestText(root));
const v105Cache=new Map();
export function loadV105Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V105_REFERENCE_FILE)),key=sha256(bytes);
 if(v105Cache.has(key))return v105Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v105'||data.baseVersion!==V105_BASE||data.endVersion!==V105_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V105_BASE||entry.toVersion!==V105_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V105_BASE,current);
 for(let version=V105_BASE+1;version<=V105_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v105Cache.set(key,loaded);
 return loaded;
}
export function chainReportV105(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V105_BASE||version>V105_END)return empty;
 const {at,transient:transientNames}=loadV105Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V105_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V105_END;v++)if(at.get(v).has(name)&&!at.get(V105_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV105(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('airing_history','airing_history_by_film','airing_history_by_start')",'n')).n};
}
async function windowFactsV105(binding){
 const family=await acceptanceProbe(()=>familyFactV105(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV105(family){return !!family&&family.objects===0;}
function landedShapeV105(family){return !!family&&family.objects===3;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV105(){return [];}
export function classifyV105(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV105(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV105(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV105(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV105(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V105_BASE||version>V105_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V105_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV105(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:106};
}
export async function readV105(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV105(state,{root});
 state.windowFacts=await windowFactsV105(binding,state);
 return state;
}
const imageOfV105=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v105View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v105',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV105(state)}:null;
export const v105ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V105_REFERENCE_FILE)));
export async function executeV105(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v105';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV105(binding,{root});
 const digest=v105ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V105_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V105_END).sort();
  return {operation:'status',window:'v105',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v105ReferenceSha256(root),filesPinned:pins,
   files:V105_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v105View(current),
   plan:{106:{remaining:current.schemaVersion===null?null:current.schemaVersion<106?[106]:[],...decideV105(current,{through:106})}},
   externalValidity:'Structural landing is version 106, one contract row, a verified chain and the empty airing_history table with its two indexes. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0105 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V105_MANIFEST[0];
 const verdict=decideV105(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v105',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v105View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v105View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before105:mark};}
 const fresh=await readV105(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v105View(fresh),beforeImage:imageOfV105(current)});
 const again=decideV105(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v105View(fresh),beforeImage:imageOfV105(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV105(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v105View(fresh),beforeImage:imageOfV105(current)});
 current=fresh;
 ctx.beforeImage=imageOfV105(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v105View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v105',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v105View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV105(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV105(current,after,item));
 }
 let after=null;
 try{after=await readV105(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV105(current,after,item));
}

// ---- AIR-946: one-file window v106 -> v107 (0107 pending enrichment signal index). Same operator, not a second one.
// Number 0107 assigned by the owner on 25 Dec 2026. Assignment is not an apply GO. Not applied. 0106 must already be applied.
export const V106_BASE=106;
export const V106_END=107;
export const V106_TARGETS=[107];
export const V106_REFERENCE_FILE='scripts/d1-migration-window-v106-reference.json';
export const V106_MANIFEST=[
 step(107,'enrichment_signal_pending','3513e5635dd8a2b6f51cbc48e18b0303595b63e5','1be337b537b7bc439899b5a7289bd1c11af6e9439f088ee3d704260d73be70da','AIR-946'),
];
export const v106ManifestText=(root=ROOT)=>V106_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv106-reference '+sha256(fs.readFileSync(path.join(root,V106_REFERENCE_FILE)))+'\n';
export const v106ManifestSha256=(root=ROOT)=>sha256(v106ManifestText(root));
const v106Cache=new Map();
export function loadV106Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V106_REFERENCE_FILE)),key=sha256(bytes);
 if(v106Cache.has(key))return v106Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v106'||data.baseVersion!==V106_BASE||data.endVersion!==V106_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V106_BASE||entry.toVersion!==V106_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V106_BASE,current);
 for(let version=V106_BASE+1;version<=V106_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v106Cache.set(key,loaded);
 return loaded;
}
export function chainReportV106(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V106_BASE||version>V106_END)return empty;
 const {at,transient:transientNames}=loadV106Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V106_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V106_END;v++)if(at.get(v).has(name)&&!at.get(V106_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV106(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='enrichment_signal_pending'",'n')).n};
}
async function windowFactsV106(binding){
 const family=await acceptanceProbe(()=>familyFactV106(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV106(family){return !!family&&family.objects===0;}
function landedShapeV106(family){return !!family&&family.objects===1;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV106(){return [];}
export function classifyV106(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV106(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV106(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV106(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV106(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V106_BASE||version>V106_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V106_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV106(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:107};
}
export async function readV106(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV106(state,{root});
 state.windowFacts=await windowFactsV106(binding,state);
 return state;
}
const imageOfV106=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v106View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v106',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV106(state)}:null;
export const v106ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V106_REFERENCE_FILE)));
export async function executeV106(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v106';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV106(binding,{root});
 const digest=v106ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V106_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V106_END).sort();
  return {operation:'status',window:'v106',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v106ReferenceSha256(root),filesPinned:pins,
   files:V106_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v106View(current),
   plan:{107:{remaining:current.schemaVersion===null?null:current.schemaVersion<107?[107]:[],...decideV106(current,{through:107})}},
   externalValidity:'Structural landing is version 107, one contract row, a verified chain and the enrichment_signal_pending index. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0106 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V106_MANIFEST[0];
 const verdict=decideV106(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v106',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v106View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v106View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before106:mark};}
 const fresh=await readV106(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v106View(fresh),beforeImage:imageOfV106(current)});
 const again=decideV106(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v106View(fresh),beforeImage:imageOfV106(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV106(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v106View(fresh),beforeImage:imageOfV106(current)});
 current=fresh;
 ctx.beforeImage=imageOfV106(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v106View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v106',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v106View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV106(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV106(current,after,item));
 }
 let after=null;
 try{after=await readV106(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV106(current,after,item));
}

// ---- AIR-1115: one-file window v107 -> v108 (0108 Person name check storage). Same operator, not a second one.
// Number 0108 is proposed; the owner assigns it. Assignment is not an apply GO. Not applied. 0107 must already be applied.
export const V107_BASE=107;
export const V107_END=108;
export const V107_TARGETS=[108];
export const V107_REFERENCE_FILE='scripts/d1-migration-window-v107-reference.json';
export const V107_MANIFEST=[
 step(108,'person_name_check','bad43e53cf0d2f9ae3f565c773e61df4a2dc55f2','49a0d296900817d7d67ac123cc88bb60bf15db3cf380a0326f2007a77afcabf5','AIR-1115'),
];
export const v107ManifestText=(root=ROOT)=>V107_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv107-reference '+sha256(fs.readFileSync(path.join(root,V107_REFERENCE_FILE)))+'\n';
export const v107ManifestSha256=(root=ROOT)=>sha256(v107ManifestText(root));
const v107Cache=new Map();
export function loadV107Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V107_REFERENCE_FILE)),key=sha256(bytes);
 if(v107Cache.has(key))return v107Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v107'||data.baseVersion!==V107_BASE||data.endVersion!==V107_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V107_BASE||entry.toVersion!==V107_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V107_BASE,current);
 for(let version=V107_BASE+1;version<=V107_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v107Cache.set(key,loaded);
 return loaded;
}
export function chainReportV107(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V107_BASE||version>V107_END)return empty;
 const {at,transient:transientNames}=loadV107Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V107_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V107_END;v++)if(at.get(v).has(name)&&!at.get(V107_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV107(binding){
 return {objects:(await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('person_name_check','person_duplicate_dismissal')",'n')).n};
}
async function windowFactsV107(binding){
 const family=await acceptanceProbe(()=>familyFactV107(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV107(family){return !!family&&family.objects===0;}
function landedShapeV107(family){return !!family&&family.objects===2;}
// The file writes no table row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV107(){return [];}
export function classifyV107(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV107(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV107(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV107(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV107(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V107_BASE||version>V107_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V107_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV107(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:108};
}
export async function readV107(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV107(state,{root});
 state.windowFacts=await windowFactsV107(binding,state);
 return state;
}
const imageOfV107=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v107View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v107',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV107(state)}:null;
export const v107ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V107_REFERENCE_FILE)));
export async function executeV107(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v107';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV107(binding,{root});
 const digest=v107ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V107_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V107_END).sort();
  return {operation:'status',window:'v107',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v107ReferenceSha256(root),filesPinned:pins,
   files:V107_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v107View(current),
   plan:{108:{remaining:current.schemaVersion===null?null:current.schemaVersion<108?[108]:[],...decideV107(current,{through:108})}},
   externalValidity:'Structural landing is version 108, one contract row, a verified chain and the tables person_name_check and person_duplicate_dismissal. One atomic batch; no table row other than schema_contract is written. Number assignment is not an apply GO. 0107 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V107_MANIFEST[0];
 const verdict=decideV107(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v107',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v107View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v107View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before107:mark};}
 const fresh=await readV107(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v107View(fresh),beforeImage:imageOfV107(current)});
 const again=decideV107(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v107View(fresh),beforeImage:imageOfV107(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV107(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v107View(fresh),beforeImage:imageOfV107(current)});
 current=fresh;
 ctx.beforeImage=imageOfV107(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v107View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v107',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v107View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV107(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV107(current,after,item));
 }
 let after=null;
 try{after=await readV107(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV107(current,after,item));
}

// ---- AIR-891: one-file window v108 -> v109 (0109 Predictions serving marker, ADR 0245 P11a). Same operator, not a second one.
// The owner assigned 0109. Assignment is not an apply GO. Not applied. 0108 must already be applied.
export const V108_BASE=108;
export const V108_END=109;
export const V108_TARGETS=[109];
export const V108_OBJECTS=27;
export const V108_REFERENCE_FILE='scripts/d1-migration-window-v108-reference.json';
export const V108_MANIFEST=[
 step(109,'prediction_serving_marker','58193986750a8151cc30eeef3f539d457c70a965','80a0bed345e4c5f6a172234a93d51337063d5e107a91e958245c766818ba0fe5','AIR-891'),
];
export const v108ManifestText=(root=ROOT)=>V108_MANIFEST.map(item=>item.version+' '+item.file+' '+item.sha256+' '+item.blob).join('\n')+'\nv108-reference '+sha256(fs.readFileSync(path.join(root,V108_REFERENCE_FILE)))+'\n';
export const v108ManifestSha256=(root=ROOT)=>sha256(v108ManifestText(root));
const v108Cache=new Map();
export function loadV108Reference(root=ROOT){
 const bytes=fs.readFileSync(path.join(root,V108_REFERENCE_FILE)),key=sha256(bytes);
 if(v108Cache.has(key))return v108Cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v108'||data.baseVersion!==V108_BASE||data.endVersion!==V108_END)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},names=Object.keys(declared),entry=declared[V58_ALTERNATE.name];
 if(names.length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==V108_BASE||entry.toVersion!==V108_END)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(V108_BASE,current);
 for(let version=V108_BASE+1;version<=V108_END;version++){
  const delta=data.steps[String(version)];
  if(!delta)throw new OperatorStop('reference_invalid',3);
  current=new Map(current);
  for(const name of delta.del)current.delete(name);
  for(const [name,value] of Object.entries(delta.set))current.set(name,value);
  at.set(version,current);
 }
 const loaded={at,sha256:key,transient:new Set(data.transient||[])};
 v108Cache.set(key,loaded);
 return loaded;
}
export function chainReportV108(state,{root=ROOT,alternateDecision=V58_ALTERNATE_DECISION}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[],knownAlternateUnapproved:[]};
 if(version===null||version<V108_BASE||version>V108_END)return empty;
 const {at,transient:transientNames}=loadV108Reference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,fingerprint)=>{for(let v=version+1;v<=V108_END;v++){const spec=at.get(v).get(name);if(spec&&stable(spec)===stable(fingerprint))return true;}return false;};
 const transient=name=>transientNames.has(name)||(()=>{for(let v=version+1;v<=V108_END;v++)if(at.get(v).has(name)&&!at.get(V108_END).has(name))return true;return false;})();
 const missing=[],changed=[],extra=[],early=[],accepted=[],pending=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else{changed.push(spec[0]+':'+name);pending.push(spec[0]+':'+name);}
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||transient(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort(),knownAlternateUnapproved:pending.sort()};
}
async function familyFactV108(binding){
 const {n:objects}=await factOf(binding,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'prediction_serving%'",'n');
 // The marker row is read only when the table exists: before the apply there is nothing to read.
 if(!objects)return {objects,marker:null};
 const row=await factOf(binding,"SELECT COUNT(*) AS n, COALESCE(SUM(key_scheme='legacy'),0) AS legacy, COALESCE(SUM(generation),0) AS generation, COALESCE(SUM(new_commits),0) AS commits FROM prediction_serving",'n','legacy','generation','commits');
 return {objects,marker:{rows:row.n,legacyRows:row.legacy,generation:row.generation,newCommits:row.commits}};
}
async function windowFactsV108(binding){
 const family=await acceptanceProbe(()=>familyFactV108(binding));
 return {family:family.ok?family.value:null,familyReadable:family.ok};
}
function predecessorShapeV108(family){return !!family&&family.objects===0;}
// The table, its 26 triggers and the one inert row (legacy, generation 0, no new commit).
function landedShapeV108(family){const m=family&&family.marker;return !!m&&family.objects===V108_OBJECTS&&m.rows===1&&m.legacyRows===1&&m.generation===0&&m.newCommits===0;}
// The file rewrites no existing row, so there is nothing to preserve beyond the verified chain.
function preservedProblemsV108(){return [];}
export function classifyV108(before,after,item){
 if(!after||!after.chain)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const facts=after.windowFacts,family=facts&&facts.family;
 const landed=after.schemaVersion===item.to&&after.contract.length===1&&after.chain.verified&&landedShapeV108(family);
 const notLanded=after.schemaVersion===item.from&&after.contract.length===1&&after.chain.verified&&predecessorShapeV108(family);
 if(!landed&&!notLanded)return {landing:'unknown',invariants:'unknown',problems:['readback_partial_or_unexpected']};
 const problems=landed?preservedProblemsV108(before,after):[];
 return {landing:landed?'landed':'not_landed',invariants:problems.length?'failed':'hold',problems};
}
export function decideV108(state,{through,start=null,apply=false}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<V108_BASE||version>V108_END)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(!V108_TARGETS.includes(through))return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 if(version===through)return {decision:'already_at_target'};
 if(version>through)return {decision:'target_behind'};
 const facts=state.windowFacts;
 if(!facts||facts.familyReadable===false||!facts.family)return {decision:'state_unreadable'};
 if(!predecessorShapeV108(facts.family))return {decision:'partial_schema'};
 return {decision:'apply',next:109};
}
export async function readV108(binding,{root=ROOT}={}){
 const state=await readStateV76(binding);
 state.chain=chainReportV108(state,{root});
 state.windowFacts=await windowFactsV108(binding,state);
 return state;
}
const imageOfV108=state=>({schemaVersion:state.schemaVersion,family:state.windowFacts?.family??null});
const v108View=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v108',chain:state.chain,facts:state.windowFacts,beforeImage:imageOfV108(state)}:null;
export const v108ReferenceSha256=(root=ROOT)=>sha256(fs.readFileSync(path.join(root,V108_REFERENCE_FILE)));
export async function executeV108(command,{binding,ctx={track:()=>{},applied:[]},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v108';
 ctx.applied=ctx.applied||[];
 const done=ctx.applied;
 const startedMs=clock();
 let current=await readV108(binding,{root});
 const digest=v108ManifestSha256(root),opDigest=operatorSha256();
 const decidedMs=clock();
 const pins=V108_MANIFEST.every(item=>filePinned(item,fileBytes(item,root)));
 if(command==='status'){
  const beyond=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>V108_END).sort();
  return {operation:'status',window:'v108',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:v108ReferenceSha256(root),filesPinned:pins,
   files:V108_MANIFEST.map(item=>({version:item.version,file:path.basename(item.file),sha256:item.sha256,gitBlob:item.blob,scope:item.scope})),
   target:{name:PRODUCTION_DATABASE_NAME,uuid:PRODUCTION_DATABASE_ID},
   treeBeyondManifest:beyond,at:new Date(decidedMs).toISOString(),...v108View(current),
   plan:{109:{remaining:current.schemaVersion===null?null:current.schemaVersion<109?[109]:[],...decideV108(current,{through:109})}},
   externalValidity:'Structural landing is version 109, one contract row, a verified chain, the prediction_serving table with its triggers and its one inert row (legacy, generation 0, no new commit). One atomic batch; the only table rows written are that row and schema_contract. Number assignment is not an apply GO. 0108 must already be applied. rows_written is what D1 reports or unknown, and is not billed rows_written.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 if(!pins)throw new OperatorStop('file_not_pinned',3);
 const {through,start}=params;
 const item=V108_MANIFEST[0];
 const verdict=decideV108(current,{through,start,apply:true});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v108',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,through,applied:[],after:v108View(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:v108View(current)});
 const fileStatements=stepStatements(item,fileBytes(item,root)).map(sql=>binding.prepare(sql).bind());
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before108:mark};}
 const fresh=await readV108(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==item.from)throw new OperatorStop('start_mismatch',3,{applied:[],state:v108View(fresh),beforeImage:imageOfV108(current)});
 const again=decideV108(fresh,{through,start:item.from,apply:true});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:v108View(fresh),beforeImage:imageOfV108(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblemsV108(current,fresh).length)throw new OperatorStop('intervening_write',3,{applied:[],state:v108View(fresh),beforeImage:imageOfV108(current)});
 current=fresh;
 ctx.beforeImage=imageOfV108(current);
 ctx.submitted={version:item.version,file:path.basename(item.file)};
 ctx.track('unknown');
 const finish=(after,transport,outcome)=>{
  const base={file:item.file,transport,landing:outcome.landing,invariants:outcome.invariants,applied:[],state:v108View(after),beforeImage:ctx.beforeImage||null,problems:outcome.problems,retry:false};
  if(outcome.landing==='landed'&&outcome.invariants==='hold'&&transport!=='rejected'){
   ctx.track('committed');
   done.push({version:item.version,file:path.basename(item.file),sha256:item.sha256,at:new Date(clock()).toISOString()});
   ctx.submitted=null;
   return {operation:'apply',window:'v108',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,transport,landing:'landed',invariants:'hold',applied:[...done],beforeImage:ctx.beforeImage,after:v108View(after)};
  }
  if(outcome.landing==='landed'&&outcome.invariants==='failed'){
   ctx.track('committed');
   throw new OperatorStop('landed_invariant_failed',3,{...base,fileOutcome:'landed'});
  }
  if(outcome.landing==='not_landed'){
   ctx.track('none');
   throw new OperatorStop(transport==='rejected'?'statement_failed':'lost_response_not_landed',3,{...base,fileOutcome:'not_applied'});
  }
  ctx.track('unknown');
  throw new OperatorStop('write_uncertain',3,{...base,fileOutcome:'unknown'});
 };
 try{await binding.batch(fileStatements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readV108(binding,{root});}catch{after=null;}
  return finish(after,error instanceof D1Error&&error.kind==='statement'?'rejected':'lost_response',classifyV108(current,after,item));
 }
 let after=null;
 try{after=await readV108(binding,{root});}catch{after=null;}
 return finish(after,'ok',classifyV108(current,after,item));
}

const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runD1MigrationWindowProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
