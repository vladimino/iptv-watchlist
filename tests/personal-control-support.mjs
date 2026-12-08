// AIR-841: shared fixtures of the Personal Stage C control tests. Synthetic data only. Every world is a scratch SQLite file built from the REAL active migration chain (migrations/NNNN_*.sql) plus the
// STAGED Personal schemas in order (migrations/staged/personal-facts-relational.sql, then personal-control-relational.sql), which nothing applies anywhere else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

export const T0='2026-12-07T10:00:00.000Z';
export const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-control-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});

export const ACTIVE=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const STAGED_FILE='migrations/staged/personal-control-relational.sql';
export const STAGED_FACTS='migrations/staged/personal-facts-relational.sql';
const STAGED_FACTS_SQL=fs.readFileSync(STAGED_FACTS,'utf8');
const STAGED=fs.readFileSync(STAGED_FILE,'utf8');

export const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
export const sql=(file,text)=>{const r=run(file,text);if(r.status!==0)throw new Error(r.stderr);return r;};
export const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
export const one=(file,text)=>rows(file,text)[0];

export const before=path.join(root,'before.sqlite');
sql(before,ACTIVE.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
export const factsOnly=path.join(root,'facts.sqlite');
fs.copyFileSync(before,factsOnly);sql(factsOnly,STAGED_FACTS_SQL);
export const after=path.join(root,'after.sqlite');
fs.copyFileSync(factsOnly,after);sql(after,STAGED);

let counter=0;
export const STAMP='2026-12-07T09:00:00.000Z';
export const filmSql=id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T ${id}','${STAMP}');`;
export const markerSql=(stage,{state='open',generation=1,flip=1}={})=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','${state}',${generation},${flip===null?'NULL':flip},'${STAMP}');`;

// A world: a copy of the chosen template with Films, the ratings authority at d1/open (so the compat bump is observable), the film/person authority open (so canonical receipts can be inserted),
// and the requested Personal stage markers. `onBatch` is forwarded to the D1 stand-in (the concurrent-loser fixtures).
export function world({films=['film:a','film:b'],stageA=true,stageC=true,stageCState='open',template=after,onBatch=null}={}){
 const file=path.join(root,'w-'+(counter++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(template===before){if(films.length)sql(file,films.map(filmSql).join('\n'));return {file,env:{DB:d1Standin(file,{onBatch})}};}
 sql(file,films.map(filmSql).join('\n')+(stageA?markerSql('A'):'')+(stageC?markerSql('C',{state:stageCState}):'')
  +"UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;"
  +"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
  +"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-12-07T09:00:00.000Z');"
  +"INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-12-07T09:00:00.000Z');");
 return {file,env:{DB:d1Standin(file,{onBatch})}};
}
// A mutable clock: `now()` reads the current instant, `set(ms)` / `advanceMs` move it.
export function clock(start=T0){
 let ms=Date.parse(start);
 const now=()=>new Date(ms).toISOString();
 now.set=value=>{ms=typeof value==='number'?value:Date.parse(value);};
 now.advanceMs=delta=>{ms+=delta;};
 now.ms=()=>ms;
 return now;
}
export const SHA='a'.repeat(64);
export const generation=file=>one(file,'SELECT generation FROM ratings_domain_authority WHERE id=1').generation;
// One canonical_write_receipt row of a history fixture (the operation history the terminal guards assert).
export function receiptSql({requestId,origin='rated_admission_retention',operationKey,state='applied',createdAt='2026-12-07T09:30:00.000Z',nextAttemptAt='2026-12-07T11:00:00.000Z'}={}){
 const created=createdAt;
 const insert=`INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at,settled_at,operation_key) VALUES ('${requestId}','film_admission','${origin}','film','film:a','${'b'.repeat(64)}',0,NULL,2,'pending',1,'${nextAttemptAt}',NULL,'${created}','${created}',NULL,'${operationKey}');`;
 if(state==='pending')return insert;
 if(state==='applied')return insert+`\nUPDATE canonical_write_receipt SET state='applied',applied_revision=0,next_attempt_at=NULL,error_class=NULL,settled_at='${created}',updated_at='${created}' WHERE request_id='${requestId}';`;
 return insert+`\nUPDATE canonical_write_receipt SET state='abandoned',next_attempt_at=NULL,error_class='superseded_by_retry',settled_at='${created}',updated_at='${created}' WHERE request_id='${requestId}';`;
}
export const diaryRow=(file,lid)=>one(file,`SELECT * FROM personal_diary_identity WHERE lid='${lid}'`);
export const backlogRow=(file,lid)=>one(file,`SELECT * FROM personal_diary_backlog WHERE lid='${lid}'`);
export const candidateRow=(file,code)=>one(file,`SELECT * FROM personal_rated_candidate WHERE archive_sha256='${SHA}' AND code='${code}'`);
