// AIR-836: shared fixtures of the Personal relational facts tests. Synthetic data only. Every world is a scratch SQLite file built from the REAL active migration chain (migrations/NNNN_*.sql) plus the STAGED
// Personal schema (the I1+I4 carrier section of migrations/0073_personal_facts_g1_candidate.sql, tests/personal-g1-numbered.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {observe} from '../src/personal-facts.js';
import {ALL_ACTIVE,PREDECESSOR_CHAIN,FACTS_SQL} from './personal-g1-numbered.mjs';

export const T0='2026-12-06T10:00:00.000Z';
export const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-facts-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});

export const ACTIVE=ALL_ACTIVE;
// The I1+I4 carrier section of the numbered G1 file (verbatim), applied alone on the predecessor chain, as the former staged file was.
export const STAGED_SQL=FACTS_SQL;

export const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
export const sql=(file,text)=>{const r=run(file,text);if(r.status!==0)throw new Error(r.stderr);return r;};
export const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
export const one=(file,text)=>rows(file,text)[0];

// The "before" schema (the active chain only) and the "after" schema (plus the staged Personal objects).
export const before=path.join(root,'before.sqlite');
sql(before,PREDECESSOR_CHAIN.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
export const after=path.join(root,'after.sqlite');
fs.copyFileSync(before,after);sql(after,STAGED_SQL);

let counter=0;
export const STAMP='2026-12-06T09:00:00.000Z';
export const filmSql=id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T ${id}','${STAMP}');`;
export const claimSql=(id,scheme,value,{trusted=1,conflicting=0}={})=>`INSERT INTO film_external_id VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting},NULL);`;
export const markerSql=(stage,{state='open',generation=1,flip=1}={})=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','${state}',${generation},${flip===null?'NULL':flip},'${STAMP}');`;

// A world: a copy of the "after" schema with the given Films, the ratings authority at d1/open (so the compat bump is observable) and Stage A open, unless said otherwise.
export function world({films=['film:a','film:b'],stageA=true,stageB=false,stageC=false,template=after,ratingsD1=true}={}){
 const file=path.join(root,'w-'+(counter++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(template!==before)sql(file,films.map(filmSql).join('\n')+(stageA?markerSql('A'):'')+(stageB?markerSql('B'):'')+(stageC?markerSql('C'):'')+(ratingsD1?"UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;":''));
 else if(films.length)sql(file,films.map(filmSql).join('\n'));
 return {file,env:{DB:d1Standin(file)}};
}
// A clock that returns a distinct, increasing instant on every call.
export function clock(start=T0){let n=0;return ()=>new Date(Date.parse(start)+(n++)*1000).toISOString();}

// An observation of one fact through the RETAINED `observation()` (the id is the real hash).
export const obs=(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null}={})=>observe({factKey,fact,value,observedAt,source,sourceRef}).then(o=>ingestedAt?{...o,ingestedAt}:o);
export const factRow=(file,film,kind)=>one(file,`SELECT * FROM personal_fact WHERE film_id='${film}' AND kind='${kind}'`);
export const floorRow=(file,film,kind)=>one(file,`SELECT * FROM personal_floor WHERE film_id='${film}' AND kind='${kind}'`);
export const history=(file,film)=>rows(file,`SELECT * FROM personal_rating_history WHERE film_id='${film}' ORDER BY recorded_at,event_id`);
export const generation=file=>one(file,'SELECT generation FROM ratings_domain_authority WHERE id=1').generation;
// The plan of one statement, one line per step (the text form of `EXPLAIN QUERY PLAN`, which `-json` does not format).
export const plan=(file,text)=>{const r=run(file,'EXPLAIN QUERY PLAN '+text+';');if(r.status!==0)throw new Error(r.stderr);return String(r.stdout).split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');};
