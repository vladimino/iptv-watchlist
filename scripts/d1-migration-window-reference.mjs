#!/usr/bin/env node
// Generates scripts/d1-migration-window-reference.json: the exact expected schema (fingerprint of every table, index, trigger and view) of each version 38..54 of the D1 migration
// window (AIR-603), by applying the unchanged migration files, as the statements the operator would send, to scratch SQLite databases. A developer and test tool: it needs the
// `sqlite3` CLI and touches no production database. `--write` rewrites the JSON; without it the generated value is printed. tests/d1-migration-window-production.mjs requires the
// committed JSON to equal the regenerated one, so it cannot drift from the files.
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
  for(const name of names){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   if(version<56)continue;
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
// The v58 window reference (AIR-873): fingerprints of versions 58..67 (0059..0067) over the base v58. It rewrites neither the 38..54 nor the v56 reference. It declares NO accepted
// alternate: the AIR-603/AIR-719 `canonical_producer_chain` one-token exception is not carried over automatically. A drift that a live read of v58 verifies must be added here, with
// its evidence and owner decision, before any apply; until then such a drift is `changed` and the chain is `predecessor_unverified`.
export const V58_ACCEPTED_ALTERNATES={};
export function buildV58Reference(root=ROOT){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'air873-reference-'));
 try{
  const file=path.join(directory,'chain.sqlite');
  const names=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=67).sort();
  let previous=null;const data={format:1,window:'v58',baseVersion:58,endVersion:67,base:null,transient:[],acceptedAlternates:V58_ACCEPTED_ALTERNATES,steps:{}};
  for(const name of names){
   const version=Number(name.slice(0,4));
   sqlite(file,'PRAGMA foreign_keys=ON;\n'+migrationStatements(fs.readFileSync(path.join(root,'migrations',name),'utf8')).map(sql=>sql+';').join('\n')+'\n');
   if(version<58)continue;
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
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const v56=process.argv.includes('--v56'),v58=process.argv.includes('--v58');
 const text=serialize(v58?buildV58Reference():v56?buildV56Reference():buildReference());
 if(process.argv.includes('--write'))fs.writeFileSync(path.join(ROOT,v58?'scripts/d1-migration-window-v58-reference.json':v56?'scripts/d1-migration-window-v56-reference.json':'scripts/d1-migration-window-reference.json'),text);
 else process.stdout.write(text);
}
