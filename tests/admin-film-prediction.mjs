// AIR-1298: the stored-reason mapping and the words of the «Прогноз» block and of the list «Прогноз застрял». The routes run over the real schema in
// tests/film-prediction-recovery-lib.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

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
console.log('admin film prediction: ok');
