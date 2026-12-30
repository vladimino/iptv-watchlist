// AIR-1298: the stored-reason mapping and the words of the «Прогноз» block and of the list «Прогноз застрял». The routes run over the real schema in
// tests/film-prediction-recovery-lib.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const context=vm.createContext({Intl,Date,Number,String,JSON,Object,URL});
context.adminEscape=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;');
context.adminUrl=state=>'/admin/films?id='+state.id;
context.adminFilmLine=(id,href,current,title,year,extra='')=>`<a data-admin-id="${id}">${title}${extra}|${year||''}</a>`;
vm.runInContext(fs.readFileSync('src/admin/film-prediction.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/admin/film-prediction-client.js','utf8'),context);
const run=code=>vm.runInContext(code,context);

const reason=(kind,summary)=>context.filmPredictionReason({kind,validation_summary_json:summary===undefined?null:JSON.stringify(summary)});
for(const [kind,summary,code] of [
 ['parse_error',{stage:'caller_reported',claimed:{reason:'insufficient_evidence'}},'thin_facts'],
 ['parse_error',{stage:'caller_reported',claimed:{reason:'json_unparseable'}},'bad_format'],
 ['parse_error',{stage:'caller_reported',claimed:{reason:'preflight_validation_failed'}},'rejected'],
 ['parse_error',{stage:'caller_reported'},'unknown'],
 ['parse_error',{stage:'prediction_schema'},'bad_format'],
 ['parse_error',undefined,'bad_format'],
 ['validation_error',undefined,'rejected'],
 ['validation_failure',{stage:'prediction_schema'},'rejected'],
 ['storage_error',undefined,'not_saved'],
 ['model_error',undefined,'unknown'],
])assert.equal(reason(kind,summary),code,kind+' '+JSON.stringify(summary));

const markup=view=>context.adminPredictionMarkup(view,false,'');
const ready=over=>({state:'ready',prediction:null,failure:null,queued:false,...over});
assert.match(markup(ready({prediction:{rating:4.5,generatedAt:'2026-12-28T10:00:00.000Z'}})),/4,5 ★ · посчитан 28 декабря/);
assert.match(markup(ready({queued:true})),/Ещё не посчитан — фильм в очереди\./);
assert.match(markup(ready({})),/<p>Ещё не посчитан\.<\/p>/);
assert.doesNotMatch(markup(ready({})),/в очереди/);
const failure={stuck:false,attempts:2,failedAt:'2026-12-27T10:00:00.000Z',retryAt:'2099-01-02T10:00:00.000Z',reason:'bad_format',version:'v'};
assert.match(markup(ready({failure})),/Не получилось, повторим 2 января\.<\/p><p>Причина: модель ответила не по форме\./);
assert.doesNotMatch(markup(ready({failure})),/data-prediction-requeue/);
const stuck=markup(ready({failure:{...failure,stuck:true,attempts:10,reason:'thin_facts'}}));
assert.match(stuck,/Застрял после 10 попыток, последняя — 27 декабря\./);
assert.match(stuck,/мало сведений о фильме, модели не на что опереться\./);
assert.match(stuck,/<button type="button" class="pc-link" data-prediction-requeue>Вернуть в очередь<\/button>/);
assert.match(markup({done:true,queued:true}),/Вернули в очередь\./);
assert.doesNotMatch(markup({done:true,queued:false}),/очередь/);
assert.match(markup({state:'unavailable'}),/Сейчас недоступен/);
assert.equal(markup({state:'absent'}),'');

assert.equal(context.adminStuckMarkup({status:'ready',rows:[],total:0}),'','nobody stuck: nothing is shown');
const list=context.adminStuckMarkup({status:'ready',total:2,rows:[{filmId:'film:1',title:'Сталкер',year:1979,reason:'thin_facts'}]});
assert.match(list,/Прогноз застрял · 2/);
assert.match(list,/Сталкер<small>мало сведений о фильме<\/small>\|1979/);
assert.match(context.adminStuckMarkup({status:'error',rows:[],total:0}),/Список не прочитан/);

assert.match(fs.readFileSync('public/admin.html','utf8'),/id="admin-stuck"/);

// Compare-and-set: the row moves between the SELECT and the DELETE. Real SQLite, the real statements.
{
 // the sqlite3 CLI: CI shards run Node 20, which has no node:sqlite
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-requeue-')),file=path.join(directory,'db');
 const sql=(text,binds=[])=>{let at=0;const out=execFileSync('sqlite3',['-json',file],{input:text.replace(/\?/g,()=>{const value=binds[at++];return typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";})+';',encoding:'utf8'});return out.trim()?JSON.parse(out):[];};
 sql('CREATE TABLE film_prediction_retry (film_id TEXT PRIMARY KEY,attempts INTEGER,retry_at TEXT,failed_at TEXT,kind TEXT,validation_summary_json TEXT,updated_at TEXT); CREATE TABLE film_prediction_pointer (film_id TEXT PRIMARY KEY)');
 const insert=version=>sql("INSERT OR REPLACE INTO film_prediction_retry VALUES ('film:1',10,NULL,'f','parse_error',NULL,?)",[version]);
 let beforeDelete=null,afterDelete=null;
 const statement=(text,binds=[])=>({bind:(...next)=>statement(text,next),all:async()=>{
  if(!text.startsWith('DELETE'))return {results:sql(text,binds)};
  beforeDelete?.();const results=sql(text,binds);afterDelete?.();return {results};
 }});
 context.FilmPersonAuthority={database:()=>({prepare:statement}),one:async(db,text,binds)=>(await db.prepare(text).bind(...binds).all()).results[0]??null};
 context.FilmPredictionSelection={RETRY_BUDGET:10};
 const requeue=()=>context.filmPredictionRequeue({},'film:1',{attempts:10,version:'v1'});
 insert('v1');beforeDelete=()=>insert('v2');
 assert.equal((await requeue()).result,'changed','the row the owner did not see is not removed');
 assert.equal(sql('SELECT updated_at FROM film_prediction_retry')[0].updated_at,'v2');
 insert('v1');beforeDelete=null;afterDelete=()=>insert('v3');
 assert.deepEqual({...await requeue()},{result:'requeued',queued:false},'removed, then recorded anew: never «nothing was touched»');
 fs.rmSync(directory,{recursive:true,force:true});
}

// The click: a press that did not answer «requeued» is worded from a fresh read, and the list keeps a Film not proven unstuck.
{
 const failure={stuck:true,attempts:10,failedAt:'2026-12-27T10:00:00.000Z',retryAt:null,reason:'thin_facts',version:'v1'};
 const stuckRead={ok:true,body:{state:'ready',prediction:null,failure,queued:false}};
 const freeRead={ok:true,body:{state:'ready',prediction:null,failure:null,queued:true}};
 const lostRead={ok:false,error:'network'};
 context.ADMIN_API='/api/admin';context.crypto={randomUUID:()=>'00000000-0000-0000-0000-000000000000'};
 const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
 const press=async(post,after)=>{
  const reads=[stuckRead,after];
  context.adminCall=async path=>path.endsWith('/prediction')?reads.shift():{ok:true,body:{state:'ready',total:0,items:[]}};
  context.fetch=async()=>{if(post==='lost')throw new Error('network');return {ok:true,json:async()=>({result:post})};};
  run("Object.assign(adminStuck,{status:'ready',loading:false,total:1,rows:[{filmId:'film:1',title:'x',reason:'unknown'}]})");
  let click;const slot={innerHTML:'',hidden:true,getAttribute:()=>'film:1',addEventListener:(type,handler)=>{click=handler;}};
  context.adminBindPrediction({querySelector:()=>slot});await settle();
  await click({target:{closest:()=>({})}});
  return {html:slot.innerHTML,listed:run('adminStuck.rows.length')};
 };
 let got=await press('lost',freeRead);
 assert.match(got.html,/Фильм больше не застрял\./);assert.doesNotMatch(got.html,/Не получилось/);assert.equal(got.listed,0);
 got=await press('lost',lostRead);
 assert.match(got.html,/Неизвестно, получилось ли/);assert.doesNotMatch(got.html,/Не получилось/);assert.equal(got.listed,1);
 got=await press('lost',stuckRead);
 assert.match(got.html,/Не получилось\. Попробуй ещё раз\./);assert.equal(got.listed,1);
 got=await press('changed',lostRead);
 assert.match(got.html,/Ничего не трогали/);assert.equal(got.listed,1);
 got=await press('requeued',freeRead);
 assert.match(got.html,/Счётчик попыток обнулён\./);assert.equal(got.listed,0);

 // A list load already in flight during a requeue must not bring the Film back.
 const answers=[];context.adminCall=()=>new Promise(resolve=>answers.push(resolve));
 run("Object.assign(adminStuck,{status:'ready',total:1,rows:[{filmId:'film:1',title:'x',reason:'unknown'}]})");
 const stale=context.adminStuckLoad();context.adminStuckDrop('film:1');
 answers[1]({ok:true,body:{state:'ready',total:0,items:[]}});
 answers[0]({ok:true,body:{state:'ready',total:1,items:[{filmId:'film:1'}]}});
 await stale;await settle();
 assert.equal(run('adminStuck.rows.length'),0);
}
console.log('admin film prediction: ok');
