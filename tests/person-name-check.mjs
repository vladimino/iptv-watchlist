// AIR-1117 / AIR-1114, ADR 0296 decisions 1 to 4: the normalization and comparison of names, the verdict rule, and the lane pass on the migrated schema with an injected model. No network, no real name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as R from '../src/domain/person-name-check.js';
import {runNameCheck,IMPORTANT_SQL} from '../src/person-name-check.js';
import {drainPerson} from '../src/person-enrichment-executor.js';
import {PRICING,assertModel} from '../src/person-enrichment-ai.js';

// ---- equality (AIR-1114): case, ё/е, hyphens and spaces, punctuation, «мл.»; spelling variants differ ----
for(const [a,b] of [['Пётр Ли','петр ли'],['Жан-Клод Ван Дамм','Жан Клод Вандамм'],['Роберт Дауни-мл.','Роберт Дауни младший'],['Ричард Старший','ричард ст.'],['Шон О’Нил','Шон О\'Нил'],['Дж. К. Симмонс','Дж К Симмонс'],['Ким, Ки Дук','Ким Ки-дук']])assert.equal(R.sameName(a,b),true,a+' = '+b);
for(const [a,b] of [['Брюс Уиллис','Брюс Уилис'],['Роберт Дауни мл.','Роберт Дауни'],['Роберт Дауни мл.','Роберт Дауни ст.'],['',''],['.','-']])assert.equal(R.sameName(a,b),false,a+' != '+b);

// ---- input: a non-Cyrillic name alias; aka only Latin and only when nothing else gives an input ----
const alias=(value,type,recordId='r')=>({value,type,recordId});
assert.equal(R.inputName([alias('Full Birth Name','aka'),alias('Short Name','credit')]),'Short Name');
assert.equal(R.inputName([alias('Имя','credit'),alias('宋康昊','aka'),alias('Song Kang-ho','aka')]),'Song Kang-ho');
assert.equal(R.inputName([alias('宋康昊','original'),alias('Song Kang-ho','aka')]),'宋康昊');
assert.equal(R.inputName([alias('Имя','original'),alias('宋康昊','aka')]),null);
assert.equal(R.inputName([]),null);

// ---- the verdict rule ----
const {FIRST_VOICE:D,SECOND_VOICE:G,THIRD_VOICE:Q,decideVerdict,nextVoice}=R;
const verdict=(current,answers,writer=null)=>decideVerdict({current,writer,answers:answers.map(([model,answer])=>({model,answer}))});
assert.deepEqual(verdict('Имя',[[D,'имя']]),{verdict:'confirmed',proposal:null,model:D});
assert.equal(verdict('Имя',[[D,'Другое']]),null);
assert.deepEqual(verdict('Имя',[[D,'Другое'],[G,'Имя']]),{verdict:'confirmed',proposal:null,model:G});
assert.deepEqual(verdict('Имя',[[D,'Другое'],[G,'Третье']]),{verdict:'doubt',proposal:'Другое',model:D});
assert.deepEqual(verdict('Имя',[[D,null],[G,'Третье']]),{verdict:'doubt',proposal:'Третье',model:G});
assert.deepEqual(verdict('Имя',[[D,null],[G,null]]),{verdict:'doubt',proposal:null,model:G});
// no self-confirmation: a name gemma wrote is confirmed by the first voice alone; its different answer stays a doubt; only an unusable first answer asks the third
assert.equal(nextVoice({current:'Имя',writer:G}),D);
assert.equal(verdict('Имя',[[D,'Имя']],G).verdict,'confirmed');
assert.deepEqual(verdict('Имя',[[D,'Другое']],G),{verdict:'doubt',proposal:'Другое',model:D});
assert.equal(nextVoice({current:'Имя',writer:G,first:{proposal:null}}),Q);
assert.equal(verdict('Имя',[[D,null],[Q,'Имя']],G).verdict,'confirmed');
assert.equal(verdict('Имя',[[D,'Другое'],[Q,'Имя']],Q).verdict,'doubt');
// a name the first voice wrote: gemma opens and qwen is the second voice (amendment 3); the writer is never asked
assert.equal(nextVoice({current:'Имя',writer:D}),G);
assert.equal(nextVoice({current:'Имя',writer:D,first:{proposal:'имя'}}),null);
for(const proposal of ['Другое',null])assert.equal(nextVoice({current:'Имя',writer:D,first:{proposal}}),Q);
assert.equal(verdict('Имя',[[G,'Имя']],D).verdict,'confirmed');
assert.equal(verdict('Имя',[[G,'Другое']],D),null);
assert.deepEqual(verdict('Имя',[[G,'Другое'],[Q,'Имя']],D),{verdict:'confirmed',proposal:null,model:Q});
assert.deepEqual(verdict('Имя',[[G,'Другое'],[Q,'Третье']],D),{verdict:'doubt',proposal:'Другое',model:G});
assert.deepEqual(verdict('Имя',[[G,null],[Q,'Третье']],D),{verdict:'doubt',proposal:'Третье',model:Q});
assert.deepEqual(verdict('Имя',[[G,null],[Q,null]],D),{verdict:'doubt',proposal:null,model:Q});
for(const model of [D,G,Q]){assert.equal(assertModel(model),model);assert.ok(PRICING[model].input>0);}

// ---- the lane pass ----
const AT='2026-12-25T10:00:00.000Z',LEASE='lease-1';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
// the storage of migration 0108 (AIR-1115); used only until that file is in the chain
const STORAGE=`CREATE TABLE IF NOT EXISTS person_name_check (person_id TEXT PRIMARY KEY,checked_name TEXT NOT NULL,input_name TEXT,prompt_version TEXT NOT NULL,verdict TEXT CHECK (verdict IN ('confirmed','doubt')),proposal TEXT,model TEXT,first_done INTEGER NOT NULL DEFAULT 0 CHECK (first_done IN (0,1)),first_proposal TEXT,first_omitted INTEGER NOT NULL DEFAULT 0,first_broken INTEGER NOT NULL DEFAULT 0,second_omitted INTEGER NOT NULL DEFAULT 0,second_broken INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,retry_at TEXT CHECK (retry_at IS NULL OR length(retry_at)=24),updated_at TEXT NOT NULL CHECK (length(updated_at)=24),CHECK (proposal IS NULL OR verdict='doubt'),CHECK (first_proposal IS NULL OR first_done=1)) STRICT;`;
const base=migrated();let n=0;
const q=value=>value===null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
function world({storage=true}={}){
 const file=base.replace(/\.sqlite$/,'-n'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`PRAGMA foreign_keys=OFF;
  INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');
  INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');
  INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${LEASE}','2030-01-01T00:00:00.000Z','${AT}');
  DELETE FROM published_epg_authority;INSERT INTO published_epg_authority (id,mode,cutover,programme_run_id,generation,watchlist_generation) VALUES (1,'d1','open','run',1,1);`);
 // the fixture seeds rows directly; the write fences of the Person tables are not under test here
 exec(file,sql(file,"SELECT name FROM sqlite_master WHERE type='trigger'").map(row=>'DROP TRIGGER "'+row.name+'";').join(''));
 if(storage)exec(file,STORAGE);else exec(file,'DROP TABLE IF EXISTS person_name_check;');
 return file;
}
// one Person with one member record: a shown name (external TMDB translation, the owner's, or written by a model) and name aliases
function person(file,key,{name=null,by='tmdb',input='Latin '+key,role='director',film='film:1',ordinal=0}={}){
 const id='person:tmdb_actor/'+key;
 let text=`PRAGMA foreign_keys=OFF;
  INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','tmdb_actor/${key}',1,'${AT}');
  INSERT OR IGNORE INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${id}','tmdb','${AT}','${AT}');
  INSERT OR IGNORE INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run','programme',${Number(film.split(':')[1])},'${film}');
  INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('${film}','${id}','${id}','${role}','tmdb',${ordinal},'${AT}');`;
 if(input)text+=`INSERT OR IGNORE INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${id}','${id}','name',${q(input)},'tmdb','credit','${AT}');`;
 if(name&&by==='owner')text+=`INSERT INTO person_dimension (person_id,dimension,status,source,authority,value,provenance_json,updated_at) VALUES ('${id}','localization','reviewed','owner','owner',${q(name)},'{}','${AT}');`;
 else if(name){
  const provenance=by==='tmdb'?{kind:'ru_translation',proof:{key:'1',responseDigest:'a'.repeat(64)},language:'ru',languageBasis:'explicit',languageValue:name}:{validated:true,kind:'ru_translation',model:by,promptVersion:'pn-ai-1',inputDigest:'d',acceptedValue:name};
  text+=`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${id}','${by==='tmdb'?'tmdb':'ai'}',${q(name)},'v',${q(JSON.stringify(provenance))},'r','${AT}','${AT}');`;
 }
 exec(file,text);
 return id;
}
const rename=(file,id,name)=>exec(file,`UPDATE person_localization_source SET value=${q(name)},provenance_json=json_set(provenance_json,'$.languageValue',${q(name)}) WHERE person_id='${id}';`);
const rows=file=>Object.fromEntries(sql(file,'SELECT * FROM person_name_check').map(row=>[row.person_id.split('/')[1],row]));
// answers: {model: {input name: Russian name | null | 'omit'}}
function models(answers){
 const calls=[];
 const runner=async(model,body)=>{
  const lines=body.messages[1].content.split('\n').map(line=>JSON.parse(line));
  calls.push({model,names:lines.map(line=>line.name),body});
  const table=answers[model];
  if(table instanceof Error)throw table;
  return {response:JSON.stringify(lines.filter(line=>table?.[line.name]!=='omit').map(line=>({id:line.id,ru:table?.[line.name]??null,confidence:'high'}))),usage:{prompt_tokens:100,completion_tokens:50}};
 };
 return {runner,calls};
}
let minute=0;
const later=(ms=(++minute)*60e3)=>new Date(Date.parse(AT)+ms).toISOString();
const ON=file=>({DB:d1Standin(file),PERSON_NAME_CHECK:'on'});
const pass=(env,runner,now=later())=>runNameCheck(env,{runner,generation:7,leaseId:LEASE,now});

// off (absent or any other value), no runner: no database read and no model call
{
 const never={prepare(){throw new Error('read');},batch(){throw new Error('read');}};
 for(const value of [undefined,'off','true'])assert.deepEqual(await pass({DB:never,PERSON_NAME_CHECK:value},async()=>{throw new Error('called');}),{ran:false,reason:'off'});
 assert.equal((await pass({DB:never,PERSON_NAME_CHECK:'on'},null)).reason,'ai_off');
}
// switched on before the migration: inert
{
 const file=world({storage:false});
 if(!sql(file,"SELECT 1 FROM sqlite_master WHERE name='person_name_check'").length){
  person(file,1,{name:'Имя'});
  assert.equal((await pass(ON(file),async()=>{throw new Error('called');})).reason,'no_schema');
 }
}
// important People only, the two voices, no self-confirmation, no input, the owner, a renamed Person
{
 const file=world(),env=ON(file);
 const a=person(file,1,{name:'Анна Один'});
 person(file,2,{name:'Борис Два',role:'actor',ordinal:0});
 person(file,3,{name:'Вера Три',role:'actor',ordinal:1});
 person(file,4,{name:'Глеб Четыре',by:G,role:'actor',ordinal:2});
 person(file,5,{name:'Дина Пять',role:'actor',ordinal:3}); // fourth billed: not important
 person(file,6,{name:'Егор Шесть',by:'owner'});
 person(file,7,{name:'Жанна Семь',input:null});
 person(file,8,{}); // no name
 person(file,9,{name:'Зоя Девять',by:G});
 assert.deepEqual(sql(file,IMPORTANT_SQL.replace('?','3')).map(row=>Number(row.person_id.split('/')[1])).sort(),[1,2,3,4,6,7,8,9]);
 const m=models({[D]:{'Latin 1':'анна  один','Latin 2':'Борис Двойной','Latin 3':'Вера Третья','Latin 4':'Глеб Четвертый',[`Latin 9`]:null},[G]:{'Latin 2':'Борис Два','Latin 3':'Вера Трётья'},[Q]:{'Latin 9':'Зоя Девять'}});
 const first=await pass(env,m.runner);
 assert.deepEqual([first.ran,first.model,first.asked,first.confirmed,first.doubts,first.settled],[true,D,5,1,1,1]);
 assert.deepEqual(m.calls[0].names.sort(),['Latin 1','Latin 2','Latin 3','Latin 4','Latin 9']);
 assert.equal(m.calls[0].body.reasoning_effort,'none');
 assert.ok(!m.calls[0].body.messages[1].content.includes('Анна'),'the model never sees the current name');
 assert.equal(first.cost.known,true);
 assert.deepEqual([rows(file)[7].verdict,rows(file)[7].proposal,rows(file)[7].input_name],['doubt',null,null]);
 assert.deepEqual([rows(file)[4].verdict,rows(file)[4].proposal],['doubt','Глеб Четвертый']);
 assert.equal((await pass(env,m.runner)).model,G);
 assert.deepEqual(m.calls[1].names.sort(),['Latin 2','Latin 3']);
 assert.deepEqual(m.calls[1].body.chat_template_kwargs,{enable_thinking:false});
 assert.equal((await pass(env,m.runner)).model,Q);
 const all=rows(file);
 assert.deepEqual([1,2,3,9].map(key=>[all[key].verdict,all[key].proposal,all[key].model]),[['confirmed',null,D],['confirmed',null,G],['doubt','Вера Третья',D],['confirmed',null,Q]]);
 assert.equal(all[5],undefined);assert.equal(all[6],undefined);assert.equal(all[8],undefined);
 // nothing left: the pass rests and computes nothing
 assert.equal((await pass(env,m.runner)).reason,'none');
 assert.equal((await pass(env,m.runner,later(minute*60e3+1000))).reason,'resting');
 assert.equal(m.calls.length,3);
 // no name was changed
 assert.equal(sql(file,'SELECT COUNT(*) n FROM person_localization_source')[0].n,7);
 // a changed name is checked again
 rename(file,a,'Анна Новая');
 const again=await pass(env,m.runner,later((minute+=30)*60e3));
 assert.deepEqual([again.ran,again.asked],[true,1]);
 assert.equal(rows(file)[1].checked_name,'Анна Новая');
}
// names DeepSeek wrote: gemma then qwen, DeepSeek is never asked; a name of another writer keeps its order in the same requests
{
 const file=world(),env=ON(file);
 person(file,1,{name:'Анна Один',by:D});
 person(file,2,{name:'Борис Два',by:D});
 person(file,3,{name:'Вера Три'});
 const m=models({[D]:{'Latin 3':'Вера Иная'},[G]:{'Latin 1':'Анна Один','Latin 2':'Борис Иной','Latin 3':'Вера Три'},[Q]:{'Latin 2':'Борис Третий'}});
 const at=(minute+=30)*60e3;
 assert.deepEqual([(await pass(env,m.runner,later(at))).model,m.calls[0].names.sort()],[G,['Latin 1','Latin 2']]);
 assert.deepEqual([rows(file)[1].verdict,rows(file)[1].model],['confirmed',G]);
 assert.deepEqual([rows(file)[2].verdict,rows(file)[2].first_done,rows(file)[2].first_proposal,rows(file)[2].model],[null,1,'Борис Иной',G]);
 for(let i=1;i<5;i++)await pass(env,m.runner,later(at+i*60e3));
 minute+=5;
 assert.deepEqual(m.calls.map(call=>call.model),[G,Q,D,G]);
 assert.deepEqual([rows(file)[2].verdict,rows(file)[2].proposal,rows(file)[2].model],['doubt','Борис Иной',G]);
 assert.deepEqual([rows(file)[3].verdict,rows(file)[3].model],['confirmed',G]);
}
// the writer of an unchanged name becomes DeepSeek mid-check: DeepSeek's stored answer is not read as gemma's, the check starts again
{
 const file=world(),env=ON(file);
 const id=person(file,1,{name:'Имя'});
 const m=models({[D]:{'Latin 1':'Другое'},[G]:{'Latin 1':'Третье'}});
 await pass(env,m.runner,later((minute+=30)*60e3));
 assert.deepEqual([rows(file)[1].first_proposal,rows(file)[1].model],['Другое',D]);
 exec(file,`UPDATE person_localization_source SET source='ai',provenance_json=${q(JSON.stringify({validated:true,kind:'ru_translation',model:D,promptVersion:'pn-ai-1',inputDigest:'d',acceptedValue:'Имя'}))} WHERE person_id='${id}';`);
 assert.equal((await pass(env,m.runner,later((minute+=30)*60e3))).model,G);
 assert.deepEqual([rows(file)[1].first_proposal,rows(file)[1].model,rows(file)[1].verdict],['Третье',G,null]);
}
// a failed call is no verdict and no attempt; the model backs off; the guards refuse a lost lease
{
 const file=world(),env=ON(file);
 person(file,1,{name:'Имя'});
 const broken=models({[D]:new Error('5028 gone')});
 const now=later((minute+=30)*60e3);
 assert.equal((await pass(env,broken.runner,now)).reason,'call_failed');
 assert.deepEqual(rows(file),{});
 assert.equal((await pass(env,broken.runner,later(minute*60e3+5000))).reason,'rate');
 assert.equal(broken.calls.length,1);
 const lost=models({[D]:{'Latin 1':'Имя'}});
 assert.equal((await runNameCheck(env,{runner:lost.runner,generation:7,leaseId:'other',now:later((minute+=60)*60e3)})).reason,'guarded_out');
 assert.equal(lost.calls.length,0);
 assert.equal((await pass(env,lost.runner,later((minute+=60)*60e3))).confirmed,1);
}
// 20 names a request; a model is not asked twice within three seconds
{
 const file=world(),env=ON(file);
 for(let i=1;i<=25;i++)person(file,i,{name:'Имя',film:'film:'+i});
 const m=models({[D]:Object.fromEntries(Array.from({length:25},(_,i)=>['Latin '+(i+1),'Имя']))});
 const at=(minute+=30)*60e3;
 assert.equal((await pass(env,m.runner,later(at))).asked,20);
 assert.equal((await pass(env,m.runner,later(at+1000))).reason,'rate');
 assert.equal((await pass(env,m.runner,later(at+3000))).asked,5);
}
// five readable answers that leave a Person out end that voice; the second voice still decides
{
 const file=world(),env=ON(file);
 person(file,1,{name:'Имя'});
 const m=models({[D]:{'Latin 1':'omit'},[G]:{'Latin 1':'Имя'}});
 for(let i=0;i<5;i++)assert.equal((await pass(env,m.runner,later((minute+=2000)*60e3))).model,D);
 assert.deepEqual([rows(file)[1].first_omitted,rows(file)[1].first_done,rows(file)[1].first_proposal,rows(file)[1].verdict],[5,1,null,null]);
 assert.equal((await pass(env,m.runner,later((minute+=2000)*60e3))).confirmed,1);
}
// the executor slice runs the pass under its lease; with the switch off no model is called
for(const value of ['on',undefined]){
 const file=world();
 exec(file,`DELETE FROM projection_run;`);
 person(file,1,{name:'Имя'});
 const m=models({[D]:{'Latin 1':'Имя'}});
 const env={DB:d1Standin(file),...(value?{PERSON_NAME_CHECK:value}:{})};
 const out=await drainPerson(env,{runId:'r-executor',clock:()=>AT,personAi:m.runner,fetchImpl:async()=>{throw new Error('offline');}});
 // the historical name fallback (gemma, pn-ai-1) is not concerned: only the first voice of the check is counted
 assert.equal(m.calls.filter(call=>call.model===D).length,value?1:0,out.stop+' '+out.counts.lastError);
 assert.equal(out.counts.personNameConfirmed,value?1:undefined);
}
console.log('person-name-check: ok');
