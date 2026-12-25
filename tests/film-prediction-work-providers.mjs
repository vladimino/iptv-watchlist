// P11a W1: the DORMANT membership, watched, recovery, need and material basis relations (src/film-prediction-work-providers.js) on the full migration chain, against the model-input adapter for the basis,
// and composed in the real P5 planner with the admission and availability providers. L0: a local database, no network, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as W from '../src/film-prediction-work-providers.js';
import * as M from '../src/prediction-model-input.js';
import * as S from '../src/film-prediction-selection.js';
import {admissionProvider,canonicalPolicyRelation} from '../src/film-prediction-admission-provider.js';
import {availabilityProviders} from '../src/film-prediction-availability-provider.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';
import {sha256Hex} from '../src/sha256-sync.js';

const NOW=Date.parse('2026-12-19T12:00:00.000Z'),H=3600000,iso=ms=>new Date(ms).toISOString();
const hx=value=>sha256Hex(String(value)),q=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const file=migrated();
const exec=(...statements)=>sql(file,statements.join(';\n'));
// Fixture only: rows are inserted directly, so write guards of the writers are removed from this disposable database.
for(const table of ['film_metadata_field','film_metadata_history','film_metadata','film_person_credit','prediction_recovery_intent','prediction_recovery_cohort','personal_fact','personal_stage','watchlist_film','watchlist_membership_authority'])
 for(const {name} of sql(file,`SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='${table}'`))exec(`DROP TRIGGER ${name}`);
const rows=relation=>Object.fromEntries(sql(file,relation.sql).map(({film_id,...facts})=>[film_id,facts]));
const insert=(table,row)=>exec(`INSERT OR REPLACE INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(q).join(',')})`);
const film=(id,title='Title '+id)=>{insert('film',{id,contract_version:1,original_title:title,updated_at:iso(NOW),discovered_at_ms:1});insert('film_external_id',{film_id:id,scheme:'tmdb',value:String(100+Number(id.slice(5))),trusted:1,conflicting:0,provenance_json:'{}'});};
// the Film/Person domain on D1, as the adapter reader needs it
exec("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1","UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
for(let n=1;n<=6;n++)film('film:'+n);
exec("UPDATE film SET original_title=NULL WHERE id='film:6'");

// ---- membership ----
insert('watchlist_film',{film_id:'film:1',updated_at:iso(NOW)});
exec('DELETE FROM watchlist_membership_authority');
assert.deepEqual(rows(W.membershipProvider()),{},'no marker: nobody is a member');
insert('watchlist_membership_authority',{id:1,mode:'sync',generation:1,changed_at:iso(NOW)});
assert.deepEqual(Object.keys(rows(W.membershipProvider())),['film:1']);

// ---- watched ----
const fact=(id,kind,value,source='owner')=>insert('personal_fact',{film_id:id,kind,value,observed_at:iso(NOW),source,source_key:'k'+id+kind,observation_id:hx(id+kind),rev:1,updated_at:iso(NOW)});
fact('film:1','watched',1,'letterboxd_diary');fact('film:2','watched',0);fact('film:3','watched',0);fact('film:4','rating',4);
exec('DELETE FROM personal_stage');
assert.deepEqual(rows(W.watchedProvider()),{},'a stage that is not open: every Film is unknown');
insert('personal_stage',{stage:'A',state:'open',generation:2,flip_generation:2,updated_at:iso(NOW)});
insert('personal_source_observation',{source_key:'open',kind:'watched',observation_id:hx('open'),claimed_scheme:'tmdb',claimed_value:'103',status:'pending',value:1,observed_at:iso(NOW),source:'letterboxd_export',recorded_at:iso(NOW)});
assert.deepEqual(rows(W.watchedProvider()),{'film:1':{state:'true'},'film:2':{state:'false'}},'false needs complete coverage; a rating alone is not watched');

// ---- predictions: one current version per Film ----
const SIG={profile:hx('profile'),fp:hx('fp')};
const version=(id,{generatedAt=iso(NOW-48*H),profile=SIG.profile,invalidated=null}={})=>{
 const vid=hx('v'+id);
 insert('film_prediction_fingerprint_generation',{film_id:id,generation_event_id:'g'+id,fingerprint_hash:SIG.fp,schema_version:1,prompt_version:1,prompt_version_source:'recorded',origin:'legacy_import',produced:'unknown',invalidated_at:invalidated,created_at:iso(NOW)});
 insert('film_prediction_version',{film_id:id,version_id:vid,predicted_rating:3.5,probability_4plus:0.5,confidence:'medium',profile_version:1,profile_hash:profile,prediction_prompt_version:1,generated_at:generatedAt,bound_fingerprint_generation_id:'g'+id,bound_fingerprint_hash:SIG.fp,bound_fingerprint_schema_version:1,payload_json:JSON.stringify({tasteProfileHash:profile}),payload_sha256:hx('p'),created_at:iso(NOW)});
 insert('film_prediction_pointer',{film_id:id,state:'present',version_id:vid,current_fingerprint_generation_id:'g'+id,updated_at:iso(NOW)});
 return generatedAt+'|'+SIG.fp+'|'+profile;
};
const tokens={1:version('film:1'),2:version('film:2'),3:version('film:3'),4:version('film:4',{invalidated:iso(NOW-5*H)})};

// ---- recovery ----
const cohort=(name,state='active',expires=iso(NOW+H))=>{const id='pr_'+hx(name).slice(0,24);insert('prediction_recovery_cohort',{cohort_id:id,idempotency_key:'key-000000000000-'+name,scope_hash:hx(name),request_digest:hx(name),mode:'prediction_only',film_count:1,state,created_at:iso(NOW-2*H),expires_at:expires,cancelled_at:state==='cancelled'?iso(NOW):null});return {id,expires};};
const intent=(c,id,token)=>insert('prediction_recovery_intent',{cohort_id:c.id,canonical_film_id:id,film_id:'tmdb_'+id.slice(5),mode:'prediction_only',prediction_token:token,state:'active',created_at:iso(NOW-2*H),expires_at:c.expires});
intent(cohort('live'),'film:1',tokens[1]);
intent(cohort('moved'),'film:2','2020-01-01T00:00:00.000Z|'+SIG.fp+'|'+SIG.profile);
intent(cohort('expired','active',iso(NOW-H)),'film:3',tokens[3]);
assert.deepEqual(rows(W.recoveryProvider({nowMs:NOW})),{'film:1':{cohort_ms:NOW-2*H,denied_version_id:hx('vfilm:1')}},'only the active, unexpired intent that denies the current version');
assert.throws(()=>W.recoveryProvider({}),/work_provider_now/);

// ---- basis: equal to the model-input adapter wherever a field row binds the value ----
insert('film_metadata',{film_id:'film:1',schema_version:1,payload_json:'{}',updated_at:iso(NOW),year:2001,runtime:100,genres_json:'["Drama"]',synopsis:'A story.',people_version:1});
const field=(id,name,value,at=iso(NOW))=>insert('film_metadata_field',{film_id:id,field:name,tier:'released',source:'unattributed',origin:'owner_route',observed_at:at,checked_at:at,value_digest:sha256Hex(JSON.stringify(value)),write_key:'w',written_revision:1,updated_at:at});
field('film:1','year',2001);field('film:1','runtime',100);field('film:1','genres',['Drama']);field('film:1','synopsis','A story.');
for(const [role,ordinal,person] of [['director',0,'person:d'],['actor',1,'person:b'],['actor',0,'person:a']])insert('film_person_credit',{film_id:'film:1',role,ordinal,person_id:person});
insert('film_metadata',{film_id:'film:2',schema_version:1,payload_json:'{}',updated_at:iso(NOW),year:2002,genres_json:'[]',synopsis:'  '});
const current=rows(W.basisProvider());
const record=(await M.readModelInputs({DB:d1Standin(file)},['film:1'])).get('film:1');
assert.deepEqual(current['film:1'],M.persistedBasisOf(record),'the SQL basis is the adapter basis');
assert.equal(current['film:1'].credits_signature,'actor:person:a|actor:person:b|director:person:d');
assert.deepEqual(['year','runtime','synopsis','genres','credits','original_title'].map(name=>current['film:2'][name+'_state']),['unknown','missing','missing','missing','missing','present'],'a value no field row binds is unknown, never a digest');
assert.equal(current['film:6'].original_title_state,'missing');

// ---- need ----
const basis=(id,overrides)=>insert('film_prediction_basis',{film_id:id,version_id:hx('v'+id),role:'generated_with',...current[id],...overrides,recorded_at:iso(NOW)});
basis('film:1',{year_digest:hx('older year')});
insert('film_metadata_history',{film_id:'film:1',field:'year',reason:'replaced',new_value_digest:current['film:1'].year_digest,write_key:'w',at:iso(NOW-3*H)});
const context={now:NOW,profileHash:SIG.profile,profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run'};
assert.deepEqual(rows(W.needProvider({nowMs:NOW})),{'film:1':{need_arose_ms:NOW-3*H},'film:4':{need_arose_ms:NOW-5*H}},'material change, recovery and invalidation; a current Film has no need');
assert.deepEqual(rows(W.needProvider({nowMs:NOW,activatedMs:NOW-9*H,context})),rows(W.needProvider({nowMs:NOW})),'an unchanged profile adds no cause');
assert.equal(rows(W.needProvider({nowMs:NOW,activatedMs:NOW-9*H,context:{...context,profileVersion:2}}))['film:3'].need_arose_ms,NOW-9*H);

// ---- one row per Film, then the whole composition in the real planner (statement size and parser depth included) ----
const providers={
 admission:admissionProvider({orderExpr:DISCOVERY_ORDER_EXPR,policy:canonicalPolicyRelation()}),
 ...availabilityProviders({programmeRunId:'run',nowMs:NOW}),
 membership:W.membershipProvider(),watched:W.watchedProvider(),recovery:W.recoveryProvider({nowMs:NOW}),basis:W.basisProvider(),
 need:W.needProvider({nowMs:NOW,activatedMs:NOW-9*H,context}),
};
for(const name of ['membership','watched','recovery','basis','need']){
 const got=sql(file,providers[name].sql);assert.equal(new Set(got.map(row=>row.film_id)).size,got.length,name+': one row per Film');
}
const planner=S.createSelectionPlanner(d1Standin(file),{providers,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}]))});
const inspected=Object.fromEntries((await planner.inspect(['film:1','film:2','film:3','film:4'],context)).map(row=>[row.filmId,row]));
assert.deepEqual(Object.values(inspected).map(row=>[row.filmId,row.category,row.work,row.recoveryDenied]),[
 ['film:1','watchlist','refresh',true],['film:2','not_watched',null,false],['film:3','not_watched',null,false],['film:4','not_watched','refresh',false]]);
await planner.select({size:5,context});
await planner.diagnostics(context);

// ---- dormant and read only ----
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(dir,e.name)]:[]);
const own=path.join('src','film-prediction-work-providers.js');
assert.deepEqual([...walk('src'),...walk('scripts'),'build.mjs'].filter(f=>f!==own&&!/test-classification/.test(f)&&fs.readFileSync(f,'utf8').includes('film-prediction-work-providers')),['src/film-prediction-runtime.js','scripts/bundle-scope.mjs'],'only the runtime assembly names the module');
assert.doesNotMatch(fs.readFileSync(own,'utf8').replace(/\/\/.*$/gm,''),/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\s+(INTO|TABLE|INDEX|OR|FROM|film|personal|watchlist)|\bfetch\(|\.put\(/,'the module only reads');
console.log('film-prediction-work-providers: ok');
