#!/usr/bin/env node
// Generates scripts/d1-migration-window-reference.json: the exact expected schema (fingerprint of every table, index, trigger and view) of each version 38..54 of the D1 migration
// window (AIR-603), by applying the unchanged migration files, as the statements the operator would send, to scratch SQLite databases. A developer and test tool: it needs the
// `sqlite3` CLI and touches no production database. `--write` rewrites the JSON; without it the generated value is printed. tests/d1-migration-window-production.mjs requires the
// committed JSON to equal the regenerated one, so it cannot drift from the files.
import {buildG1Candidate} from './personal-g1-candidate.mjs';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {migrationStatements} from './published-epg-production.mjs';
import {BASE_VERSION,CHECKPOINT_B,objectFingerprint,ownedName} from './d1-migration-window-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sqlite=(file,input,json=false)=>{
 const result=spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input,encoding:'utf8',maxBuffer:1<<28});
 if(result.status!==0)throw new Error(result.stderr||'sqlite3 failed');
 return result.stdout;
};
const snapshot=file=>{
 const rows=JSON.parse(sqlite(file,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view');",true)||'[]');
 return new Map(rows.filter(row=>!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
};
// The ONE documented alternate fingerprint (AIR-603, 28 Nov 2026, owner decision): production's stored text of `canonical_producer_chain` differs from migrations/0023 in a single token,
// `substr(created_at, 11, 1) = 'T'` where the file has `substr(updated_at, 11, 1) = 'T'` inside the CHECK of `updated_at`; origin unknown, never in any committed version of the file.
// It is accepted ONLY for this table, ONLY at exactly this fingerprint, and only while the table is unchanged (versions 38-54). Not a new canonical schema contract, not a general allowlist.
export const ACCEPTED_ALTERNATES={
 canonical_producer_chain:{type:'table',hash:'68a792a519e37cfe',fromVersion:38,toVersion:54,
  token:{canonical:"AND substr(updated_at, 11, 1) = 'T' AND substr(updated_at, 12, 8)",observed:"AND substr(created_at, 11, 1) = 'T' AND substr(updated_at, 12, 8)"},
  reason:'one-token drift in the CHECK of updated_at observed in production on 27 Nov 2026 (docs/evidence/d1-migration/air-603-canonical-producer-chain-drift-2026-11-28.md)'},
};
// AIR-990: versions below a window's base are replayed only to reach the base state and are never snapshotted, so they run in ONE sqlite3 session (scratch file, no durability needed: synchronous=OFF, journal in memory) instead of one process and fsync per file.
// Every version from the base on keeps its own session and snapshot, so the generated reference is byte-identical (the window tests compare it with the committed JSON).
const stmts=text=>migrationStatements(text).map(sql=>sql+';').join('\n')+'\n';
const replayTextsBelow=(file,items,base)=>{
 const below=items.filter(item=>item.version<base);
 if(below.length)sqlite(file,'PRAGMA synchronous=OFF;\nPRAGMA journal_mode=MEMORY;\nPRAGMA foreign_keys=ON;\n'+below.map(item=>stmts(item.text)).join(''));
 return items.filter(item=>item.version>=base);
};
const replayBelow=(file,root,names,base)=>{
 const items=names.map(name=>({name,version:Number(name.slice(0,4)),text:fs.readFileSync(path.join(root,'migrations',name),'utf8')}));
 const rest=replayTextsBelow(file,items,base).map(item=>item.name);
 return rest;
};
export function buildReference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air603-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=CHECKPOINT_B).sort();
  let previous=null;const data={format:1,base:null,transient:[],acceptedAlternates:Object.fromEntries(Object.entries(ACCEPTED_ALTERNATES).map(([name,{type,hash,fromVersion,toVersion,reason}])=>[name,{type,hash,fromVersion,toVersion,reason}])),steps:{}};
  for(const name of names){
   const version=Number(name.slice(0,4));
   // the statements as extracted (no comments), each ended by `;`, exactly what the operator sends
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   if(version<BASE_VERSION)continue;
   const now=snapshot(file);
   // staging objects a file creates and removes again within itself (the `*_hold` and `*_v53` tables): never in a snapshot, but their presence means the file was started
   if(version>BASE_VERSION)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===BASE_VERSION)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
export const serialize=data=>JSON.stringify(data,null,1)+'\n';
// The v56 window reference (AIR-742, AIR-719): fingerprints of versions 56..57 only (AIR-770: the held Watchlist, repair and episode files are not in this window). It does not rewrite the historical 38..54 reference. It accepts the ONE
// canonical_producer_chain alternate of AIR-603 for versions 56..57: owner decision of 2 Dec 2026 on the AIR-719 card after a live read showed exactly this
// single-token difference and 0/17 violations of the canonical CHECK. Same table, same type, same fingerprint; no production DDL rebuild, no change of 0023, no normalization.
export const V56_ACCEPTED_ALTERNATES={
 canonical_producer_chain:{type:'table',hash:'68a792a519e37cfe',canonicalHash:'068fdcaad8e8bc9d',fromVersion:56,toVersion:57,
  token:ACCEPTED_ALTERNATES.canonical_producer_chain.token,
  reason:'AIR-603 one-token drift in the CHECK of updated_at, extended to 56-57 by the owner decision of 2 Dec 2026 on AIR-719'},
};
export function buildV56Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air742-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=57).sort();
  let previous=null;const data={format:1,window:'v56',baseVersion:56,endVersion:57,base:null,transient:[],acceptedAlternates:Object.fromEntries(Object.entries(V56_ACCEPTED_ALTERNATES).map(([name,{type,hash,canonicalHash,fromVersion,toVersion,reason}])=>[name,{type,hash,canonicalHash,fromVersion,toVersion,reason}])),steps:{}};
  for(const name of replayBelow(file,root,names,56)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>56)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===56)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// The v58 window reference (AIR-873): fingerprints of versions 58..67 (0059..0067) over the base v58. It rewrites neither the 38..54 nor the v56 reference.
// The known `canonical_producer_chain` drift (the AIR-603/AIR-719 one-token difference, confirmed again by a read-only production observation on 6 Dec 2026) is carried as a PREPARED alternate
// and nothing more: it is the one token of ACCEPTED_ALTERNATES, derived by applying the unchanged chain with that one token swapped in 0023 on scratch SQLite, so both fingerprints are exact:
// `hash` for versions 58..66 and `derivedHash` for 67, the same table after the ALTERs of 0067. The operator accepts it only when an explicit owner decision is recorded in the operator
// (`V58_ALTERNATE_DECISION`, currently null); without it the drift is `changed`. No other difference is ever accepted, in either variant.
export const V58_ALTERNATE_TABLE='canonical_producer_chain';
const driftedChainFile=(root,name)=>{
 const text=fs.readFileSync(path.join(root,'migrations',name),'utf8');
 if(!name.startsWith('0023_'))return text;
 const {canonical,observed}=ACCEPTED_ALTERNATES.canonical_producer_chain.token;
 if(text.split(canonical).length!==2)throw new Error('the canonical token must occur exactly once in 0023');
 return text.replace(canonical,observed);
};
// The migration texts of the whole chain up to `upTo` with the one-token drift applied to 0023 (a fixture of what production holds; the repository files are never changed).
export const driftedMigrationTexts=(root=ROOT,upTo=67)=>fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=upTo).sort().map(name=>({name,version:Number(name.slice(0,4)),text:driftedChainFile(root,name)}));
const alternateHashes=root=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air873-drift-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const out={};
  for(const {version,text} of replayTextsBelow(file,driftedMigrationTexts(root,67),58)){
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(text).map(sql=>sql+';').join('\n')+'\n');
   if(version===58)out.hash=snapshot(file).get(V58_ALTERNATE_TABLE)[2];
   if(version===66&&snapshot(file).get(V58_ALTERNATE_TABLE)[2]!==out.hash)throw new Error('the drifted table changed before 0067');
   if(version===67)out.derivedHash=snapshot(file).get(V58_ALTERNATE_TABLE)[2];
  }
  return out;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
};
export function buildV58Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air873-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=67).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v58',baseVersion:58,endVersion:67,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',hash:hashes.hash,derivedHash:hashes.derivedHash,derivedFromVersion:67,fromVersion:58,toVersion:67,
   reason:'AIR-603/AIR-719 one-token drift in the CHECK of updated_at (substr(created_at, 11, 1) for substr(updated_at, 11, 1)), confirmed by a read-only production observation on 6 Dec 2026; prepared, accepted only on an explicit owner decision recorded in the operator'}},steps:{}};
  for(const name of replayBelow(file,root,names,58)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>58)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===58)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// The v67 window reference (AIR-863): fingerprints of versions 67..68 (0068 only) over the base v67, from the unchanged chain on scratch SQLite. The prior accepted AIR-873 alternate is carried unchanged:
// `canonical_producer_chain` at its derived fingerprint (the table after 0067), accepted only under the recorded V58 owner decision; 0068 does not touch the table. No other alternate, no broader range.
export function buildV67Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air863-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=68).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v67',baseVersion:67,endVersion:68,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:67,toVersion:68,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, which does not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,67)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>67)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===67)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
export function buildV68Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air850-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=69).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v68',baseVersion:68,endVersion:69,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:68,toVersion:69,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068 and 0069, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,68)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>68)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===68)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// The v69 window reference (AIR-794): fingerprints of versions 69..70 (0070 only) over the base v69, from the unchanged chain on scratch SQLite. The prior accepted AIR-873 alternate is carried unchanged:
// `canonical_producer_chain` at its derived fingerprint (the table after 0067), accepted only under the recorded V58 owner decision; 0070 does not touch the table. No other alternate, no broader range.
export function buildV69Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air794-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=70).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v69',baseVersion:69,endVersion:70,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:69,toVersion:70,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, 0069 and 0070, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,69)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>69)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===69)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
export function buildV70Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air813-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=71).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v70',baseVersion:70,endVersion:71,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:70,toVersion:71,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, 0069, 0070 and 0071, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,70)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>70)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===70)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
export function buildV71Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air727-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=72).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v71',baseVersion:71,endVersion:72,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:71,toVersion:72,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, 0069, 0070, 0071 and 0072, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,71)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>71)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===71)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-720: the reference of the single-file window v73 -> v74 (0074, the exceptional sealed-generation Event staging of ADR 0240 decision 7), from the real chain on scratch SQLite.
export function buildV73Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air720-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=74).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v73',baseVersion:73,endVersion:74,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:73,toVersion:74,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, 0069, 0070, 0071, 0072, 0073 and 0074, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,73)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>73)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===73)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-924: the reference of the single-file window v74 -> v75 (0075, the durable Predictions P8 shadow acknowledgement carrier of ADR 0245 decision 16), from the real chain 0001..0075 on scratch SQLite.
export function buildV74Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air924-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=75).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v74',baseVersion:74,endVersion:75,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:74,toVersion:75,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over 0068, 0069, 0070, 0071, 0072, 0073, 0074 and 0075, which do not touch the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,74)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>74)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===74)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-943: the reference of the single-file window v75 -> v76 (0076, the Watchlist Discovery receipts carrier of ADR 0232), from the real chain 0001..0076 on scratch SQLite.
export function buildV75Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air943-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=76).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v75',baseVersion:75,endVersion:76,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:75,toVersion:76,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over every later file through 0076, none of which rebuilds the table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,75)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>75)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===75)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-946: the reference of the single-file window v76 -> v77 (0077, the deferred-repair partial index), from the real chain 0001..0077 on scratch SQLite.
export function buildV76Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air946-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=77).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v76',baseVersion:76,endVersion:77,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:76,toVersion:77,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0077, which only adds one partial index; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,76)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>76)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===76)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-944: the reference of the single-file window v77 -> v78 (0078, Film discovery order), from the real chain 0001..0078 on scratch SQLite.
export function buildV77Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air944-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=78).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v77',baseVersion:77,endVersion:78,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:77,toVersion:78,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0078, which only adds nullable film columns and one expression index; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,77)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>77)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===77)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-900: the reference of the Personal G1 window v72 -> v73. The numbered file does NOT exist in the tree (no number is reserved): the candidate is GENERATED from the three staged carriers by
// scripts/personal-g1-candidate.mjs for the TENTATIVE number 73 and applied on top of the real chain 0001..0072 of `root`. At admission the owner-assigned number replaces 73 and this reference is regenerated.
export const G1_TENTATIVE_NUMBER=73;
// After admission the numbered file is in the tree and is the only source (the staged carriers are retired); before it, the candidate is generated from the carriers.
function g1Text(root,number){
 const prefix=String(number).padStart(4,'0')+'_';
 const admitted=fs.readdirSync(path.join(root,'migrations')).filter(name=>name.startsWith(prefix)&&name.endsWith('.sql'));
 if(admitted.length>1)throw new Error('ambiguous admitted file for '+number);
 return admitted.length?fs.readFileSync(path.join(root,'migrations',admitted[0]),'utf8'):buildG1Candidate({number,root}).text;
}
export function buildV72Reference(root=ROOT,{number=G1_TENTATIVE_NUMBER}={}){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air900-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const base=number-1;
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=base).sort();
  if(Number(names.at(-1).slice(0,4))!==base)throw new Error('the registry head is not the candidate predecessor');
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v72',baseVersion:base,endVersion:number,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:base,toVersion:number,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged over every later file, none of which touches the table (the G1 candidate does not either); no other object or hash is accepted'}},steps:{}};
  const files=[...names.map(name=>({version:Number(name.slice(0,4)),text:fs.readFileSync(path.join(root,'migrations',name),'utf8')})),{version:number,text:g1Text(root,number)}];
  for(const {version,text} of files){
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(text).map(sql=>sql+';').join('\n')+'\n');
   if(version<base)continue;
   const now=snapshot(file);
   if(version>base)for(const sql of migrationStatements(text)){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===base)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-898: the reference of the single-file window v78 -> v79 (0079, person_portrait_source), from the real chain 0001..0079 on scratch SQLite.
export function buildV78Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air898-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=79).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v78',baseVersion:78,endVersion:79,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:78,toVersion:79,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0079, which only adds an empty portrait table, one index and six triggers; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,78)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>78)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===78)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-764: the reference of the single-file window v79 -> v80 (0080, film_person_credit_record_by_rank), from the real chain 0001..0080 on scratch SQLite.
export function buildV79Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air764-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=80).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v79',baseVersion:79,endVersion:80,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:79,toVersion:80,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0080, which only adds one credit rank index; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,79)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>79)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===79)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-946: the reference of the single-file window v80 -> v81 (0081, published_epg_stage_live_claim), from the real chain 0001..0081 on scratch SQLite.
export function buildV80Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air946-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=81).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v80',baseVersion:80,endVersion:81,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:80,toVersion:81,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0081, which only adds one partial index on published_epg_stage; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,80)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>80)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===80)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-720 E1.2: the reference of the single-file window v81 -> v82 (0082, event_write_admission, number assigned 16 Dec 2026), from the real chain 0001..0081 on scratch SQLite.
export function buildV81Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air720-e12-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=82).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v81',baseVersion:81,endVersion:82,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:81,toVersion:82,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0082, which only adds the Events write-admission carrier (two tables, two triggers); no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,81)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>81)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===81)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-951: the reference of the single-file window v82 -> v83 (0083, upstream_cooldown_resource_class, number assigned 16 Dec 2026), from the real chain 0001..0083 on scratch SQLite.
export function buildV82Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air951-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=83).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v82',baseVersion:82,endVersion:83,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:82,toVersion:83,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0083, which only widens the upstream_cooldown scope CHECK (rebuild with two triggers) and adds upstream_coordination.resource_isolation; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,82)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>82)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===82)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-926: the reference of the three-file window v83 -> v86 (0084 witness, 0085 decision history, 0086 recovery rebuild), from the real chain 0001..0086 on scratch SQLite.
export function buildV83Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air926-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=86).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v83',baseVersion:83,endVersion:86,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:83,toVersion:86,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0086, which adds the empty P8 witness and decision-history tables and rebuilds prediction_recovery_intent; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,83)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>83)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===83)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-800: the reference of the one-file window v86 -> v87 (0087 event_publication split retirement), from the real chain 0001..0087 on scratch SQLite.
export function buildV86Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air800-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=87).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v86',baseVersion:86,endVersion:87,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:86,toVersion:87,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0087, which drops the empty 0057 event_publication split and the three unused pub_mode columns; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,86)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>86)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===86)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-738: the reference of the one-file window v87 -> v88 (0088 inert Catalog Enrichment episode schema), from the real chain 0001..0088 on scratch SQLite.
export function buildV87Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air738-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=88).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v87',baseVersion:87,endVersion:88,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:87,toVersion:88,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0088, which adds the inert Catalog Enrichment episode objects; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,87)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>87)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===87)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}

// AIR-913: the reference of the one-file window v88 -> v89 (0089 nullable personal_sync_run.working_json), from the real chain 0001..0089 on scratch SQLite.
export function buildV88Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air913-v88-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=89).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v88',baseVersion:88,endVersion:89,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:88,toVersion:89,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0089, which adds nullable personal_sync_run.working_json; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,88)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>88)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===88)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-913: the reference of the one-file window v89 -> v90 (0090 empty personal_import_chunk_candidates), from the real chain 0001..0090 on scratch SQLite.
export function buildV89Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air913-v89-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=90).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v89',baseVersion:89,endVersion:90,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:89,toVersion:90,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0090, which adds empty personal_import_chunk_candidates; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,89)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>89)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===89)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-976: the reference of the one-file window v90 -> v91 (0091 nullable published_epg_generation.discovery_replayed_at), from the real chain 0001..0091 on scratch SQLite.
export function buildV90Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air976-v90-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=91).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v90',baseVersion:90,endVersion:91,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:90,toVersion:91,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0091, which adds nullable published_epg_generation.discovery_replayed_at; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,90)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>90)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===90)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-982: the reference of the one-file window v91 -> v92 (0092 inert derived Person search index), from the real chain 0001..0092 on scratch SQLite.
export function buildV91Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air982-v91-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=92).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v91',baseVersion:91,endVersion:92,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:91,toVersion:92,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0092, which adds the derived Person search index; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,91)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>91)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===91)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1007: the reference of the one-file window v92 -> v93 (0093 nullable Stage C row fields), from the real chain 0001..0093 on scratch SQLite.
export function buildV92Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1007-v92-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=93).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v92',baseVersion:92,endVersion:93,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:92,toVersion:93,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0093, which adds the nullable Stage C row fields; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,92)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>92)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===92)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1015: the reference of the one-file window v93 -> v94 (0094 Monitor control state), from the real chain 0001..0094 on scratch SQLite.
export function buildV93Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1015-v93-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=94).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v93',baseVersion:93,endVersion:94,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:93,toVersion:94,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0094, which adds the Monitor control state tables; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,93)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>93)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===93)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1047: the reference of the one-file window v94 -> v94 (0095 film anticipation), from the real chain 0001..0094 on scratch SQLite.
export function buildV94Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1047-v94-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=95).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v94',baseVersion:94,endVersion:95,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:94,toVersion:95,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0095, which adds the film_anticipation table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,94)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>94)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===94)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1035: the reference of the one-file window v95 -> v96 (0096 film.personal_updated_at), from the real chain 0001..0094 on scratch SQLite.
export function buildV95Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1035-v95-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=96).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v95',baseVersion:95,endVersion:96,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:95,toVersion:96,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0095, which adds the film_anticipation table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,95)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>95)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===95)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1057: the reference of the one-file window v96 -> v97 (0097 Discovery archive head columns), from the real chain 0001..0097 on scratch SQLite.
export function buildV96Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1057-v96-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=97).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v96',baseVersion:96,endVersion:97,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:96,toVersion:97,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0097, which adds four columns to discovery_authority; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,96)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>96)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===96)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-946: the reference of the one-file window v97 -> v98 (0098 person_key_claim person_id index), from the real chain 0001..0098 on scratch SQLite.
export function buildV97Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air946-v97-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=98).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v97',baseVersion:97,endVersion:98,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:97,toVersion:98,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0098, which adds one index on person_key_claim; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,97)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>97)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===97)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1068: the reference of the one-file window v98 -> v99 (0099 Notification Center stage 1 tables), from the real chain 0001..0099 on scratch SQLite.
export function buildV98Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1068-v98-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=99).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v98',baseVersion:98,endVersion:99,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:98,toVersion:99,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0099, which adds five new tables and two indexes on one of them; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,98)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>98)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===98)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-946: the reference of the one-file window v99 -> v100 (0100 catalog_enrichment_state occupancy index), from the real chain 0001..0100 on scratch SQLite.
export function buildV99Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air946-v99-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=100).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v99',baseVersion:99,endVersion:100,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:99,toVersion:100,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0100, which adds one index on catalog_enrichment_state; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,99)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>99)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===99)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1077: the reference of the one-file window v100 -> v101 (0101 Letterboxd archive import storage), from the real chain 0001..0101 on scratch SQLite.
export function buildV100Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1077-v100-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=101).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v100',baseVersion:100,endVersion:101,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:100,toVersion:101,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0101, which adds five new tables and two indexes; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,100)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>100)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===100)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1096: the reference of the one-file window v101 -> v102 (0102 owner favourite channels), from the real chain 0001..0102 on scratch SQLite.
export function buildV101Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1096-v101-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=102).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v101',baseVersion:101,endVersion:102,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:101,toVersion:102,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0102, which adds one new table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,101)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>101)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===101)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1040: the reference of the one-file window v102 -> v103 (0103 retires ratings_view and ratings_document), from the real chain 0001..0103 on scratch SQLite.
export function buildV102Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1040-v102-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=103).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v102',baseVersion:102,endVersion:103,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:102,toVersion:103,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0103, which only drops the two empty Ratings tables; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,102)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>102)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===102)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
export function buildV103Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1065-v103-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=104).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v103',baseVersion:103,endVersion:104,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:103,toVersion:104,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0104, which only drops the three legacy projector tables; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,103)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>103)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===103)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1134: the reference of the one-file window v104 -> v105 (0105 person_subscription), from the real chain 0001..0105 on scratch SQLite.
export function buildV104Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1134-v104-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=105).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v104',baseVersion:104,endVersion:105,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:104,toVersion:105,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0105, which adds one new table; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,104)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>104)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===104)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1132: the reference of the one-file window v105 -> v106 (0106 airing_history), from the real chain 0001..0106 on scratch SQLite.
export function buildV105Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1132-v105-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=106).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v105',baseVersion:105,endVersion:106,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:105,toVersion:106,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0106, which adds one new table and two indexes; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,105)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>105)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===105)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-946: the reference of the one-file window v106 -> v107 (0107 enrichment_signal_pending), from the real chain 0001..0107 on scratch SQLite.
export function buildV106Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air946-v106-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=107).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v106',baseVersion:106,endVersion:107,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:106,toVersion:107,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0107, which adds one index; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,106)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>106)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===106)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-1115: the reference of the one-file window v107 -> v108 (0108 person_name_check), from the real chain 0001..0108 on scratch SQLite.
export function buildV107Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air1115-v107-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=108).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v107',baseVersion:107,endVersion:108,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:107,toVersion:108,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0108, which adds two tables; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,107)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>107)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===107)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
// AIR-891: the reference of the one-file window v108 -> v109 (0109 prediction_serving_marker), from the real chain 0001..0109 on scratch SQLite.
export function buildV108Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air891-v108-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=109).sort();
  const hashes=alternateHashes(root);
  let previous=null;
  const data={format:1,window:'v108',baseVersion:108,endVersion:109,base:null,transient:[],acceptedAlternates:{[V58_ALTERNATE_TABLE]:{type:'table',derivedHash:hashes.derivedHash,fromVersion:108,toVersion:109,
   reason:'the AIR-873 prepared and owner-accepted (decision A, 6 Dec 2026) derived fingerprint of canonical_producer_chain after 0067, carried unchanged through 0109, which adds the serving marker table and its triggers; no other object or hash is accepted'}},steps:{}};
  for(const name of replayBelow(file,root,names,108)){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   const now=snapshot(file);
   if(version>108)for(const sql of migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8'))){
    const match=/^CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? "?([A-Za-z0-9_]+)"?/i.exec(sql);
    if(match&&!now.has(match[1])&&!(previous&&previous.has(match[1])))data.transient.push(match[1]);
   }
   if(version===108)data.base=Object.fromEntries([...now].sort(([a],[b])=>a<b?-1:1));
   else{
    const set={},del=[];
    for(const [objectName,value] of now)if(!previous.has(objectName)||JSON.stringify(previous.get(objectName))!==JSON.stringify(value))set[objectName]=value;
    for(const objectName of previous.keys())if(!now.has(objectName))del.push(objectName);
    data.steps[String(version)]={set:Object.fromEntries(Object.entries(set).sort(([a],[b])=>a<b?-1:1)),del:del.sort()};
   }
   previous=now;
  }
  data.transient=[...new Set(data.transient)].sort();
  return data;
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const v108=process.argv.includes('--v108'),v107=process.argv.includes('--v107'),v106=process.argv.includes('--v106'),v105=process.argv.includes('--v105'),v104=process.argv.includes('--v104'),v103=process.argv.includes('--v103'),v102=process.argv.includes('--v102'),v101=process.argv.includes('--v101'),v100=process.argv.includes('--v100'),v99=process.argv.includes('--v99'),v98=process.argv.includes('--v98'),v97=process.argv.includes('--v97'),v96=process.argv.includes('--v96'),v95=process.argv.includes('--v95'),v94=process.argv.includes('--v94'),v56=process.argv.includes('--v56'),v58=process.argv.includes('--v58'),v67=process.argv.includes('--v67'),v68=process.argv.includes('--v68'),v69=process.argv.includes('--v69'),v70=process.argv.includes('--v70'),v71=process.argv.includes('--v71'),v72=process.argv.includes('--v72'),v73=process.argv.includes('--v73'),v74=process.argv.includes('--v74'),v75=process.argv.includes('--v75'),v76=process.argv.includes('--v76'),v77=process.argv.includes('--v77'),v78=process.argv.includes('--v78'),v79=process.argv.includes('--v79'),v80=process.argv.includes('--v80'),v81=process.argv.includes('--v81'),v82=process.argv.includes('--v82'),v83=process.argv.includes('--v83'),v86=process.argv.includes('--v86'),v87=process.argv.includes('--v87'),v88=process.argv.includes('--v88'),v89=process.argv.includes('--v89'),v90=process.argv.includes('--v90'),v91=process.argv.includes('--v91'),v92=process.argv.includes('--v92'),v93=process.argv.includes('--v93');
 const text=serialize(v108?buildV108Reference():v107?buildV107Reference():v106?buildV106Reference():v105?buildV105Reference():v104?buildV104Reference():v103?buildV103Reference():v102?buildV102Reference():v101?buildV101Reference():v100?buildV100Reference():v99?buildV99Reference():v98?buildV98Reference():v97?buildV97Reference():v96?buildV96Reference():v95?buildV95Reference():v94?buildV94Reference():v93?buildV93Reference():v92?buildV92Reference():v91?buildV91Reference():v90?buildV90Reference():v89?buildV89Reference():v88?buildV88Reference():v87?buildV87Reference():v86?buildV86Reference():v83?buildV83Reference():v82?buildV82Reference():v81?buildV81Reference():v80?buildV80Reference():v79?buildV79Reference():v78?buildV78Reference():v77?buildV77Reference():v76?buildV76Reference():v75?buildV75Reference():v74?buildV74Reference():v73?buildV73Reference():v72?buildV72Reference():v71?buildV71Reference():v70?buildV70Reference():v69?buildV69Reference():v68?buildV68Reference():v67?buildV67Reference():v58?buildV58Reference():v56?buildV56Reference():buildReference());
 if(process.argv.includes('--write'))fs.writeFileSync(path.join(ROOT,v108?'scripts/d1-migration-window-v108-reference.json':v107?'scripts/d1-migration-window-v107-reference.json':v106?'scripts/d1-migration-window-v106-reference.json':v105?'scripts/d1-migration-window-v105-reference.json':v104?'scripts/d1-migration-window-v104-reference.json':v103?'scripts/d1-migration-window-v103-reference.json':v102?'scripts/d1-migration-window-v102-reference.json':v101?'scripts/d1-migration-window-v101-reference.json':v100?'scripts/d1-migration-window-v100-reference.json':v99?'scripts/d1-migration-window-v99-reference.json':v98?'scripts/d1-migration-window-v98-reference.json':v97?'scripts/d1-migration-window-v97-reference.json':v96?'scripts/d1-migration-window-v96-reference.json':v95?'scripts/d1-migration-window-v95-reference.json':v94?'scripts/d1-migration-window-v94-reference.json':v93?'scripts/d1-migration-window-v93-reference.json':v92?'scripts/d1-migration-window-v92-reference.json':v91?'scripts/d1-migration-window-v91-reference.json':v90?'scripts/d1-migration-window-v90-reference.json':v89?'scripts/d1-migration-window-v89-reference.json':v88?'scripts/d1-migration-window-v88-reference.json':v87?'scripts/d1-migration-window-v87-reference.json':v86?'scripts/d1-migration-window-v86-reference.json':v83?'scripts/d1-migration-window-v83-reference.json':v82?'scripts/d1-migration-window-v82-reference.json':v81?'scripts/d1-migration-window-v81-reference.json':v80?'scripts/d1-migration-window-v80-reference.json':v79?'scripts/d1-migration-window-v79-reference.json':v78?'scripts/d1-migration-window-v78-reference.json':v77?'scripts/d1-migration-window-v77-reference.json':v76?'scripts/d1-migration-window-v76-reference.json':v75?'scripts/d1-migration-window-v75-reference.json':v74?'scripts/d1-migration-window-v74-reference.json':v73?'scripts/d1-migration-window-v73-reference.json':v72?'scripts/d1-migration-window-v72-reference.json':v71?'scripts/d1-migration-window-v71-reference.json':v70?'scripts/d1-migration-window-v70-reference.json':v69?'scripts/d1-migration-window-v69-reference.json':v68?'scripts/d1-migration-window-v68-reference.json':v67?'scripts/d1-migration-window-v67-reference.json':v58?'scripts/d1-migration-window-v58-reference.json':v56?'scripts/d1-migration-window-v56-reference.json':'scripts/d1-migration-window-reference.json'),text);
 else process.stdout.write(text);
}
