// AIR-919 (P17c): the scoped view reader against the legacy whole-catalog read as the PARITY ORACLE, on the real migration chain (sqlite D1 stand-in). Local only.
// The same facts are seeded twice, as the legacy rows (`prediction_pointer`, `prediction_fingerprint`, keyed by the storage id) and as the relational rows (`film_prediction_*`, keyed by `film.id`
// and reached through `film_external_id`). The scoped read of some keys must equal what `PredictionD1.derivedIndex` returns for those keys.
import assert from 'node:assert/strict';
import * as R from '../src/film-prediction-repository.js';
import * as PD from '../src/prediction-d1.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {resolveStorageKeys,readViewEntries,viewEntryOf,isStorageKey,createPredictionViewRead,closeIdentity,resolveStorageKeysSetWise} from '../src/prediction-view-reader.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const file=migrated();
sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
const mood=(fingerprint,prediction)=>({labels:[...(fingerprint?.moodLabels||[]),...(prediction?.moodLabels||[])].sort()});

// key -> {film, scheme}; a Letterboxd key and a tmdb key, plus the negative cases
const cases=[
 {key:'lidA',film:'film:a',ext:['letterboxd','lidA'],prediction:true,fingerprint:true},
 {key:'tmdb_101',film:'film:b',ext:['tmdb','101'],prediction:true,fingerprint:true},
 {key:'lidFp',film:'film:fp',ext:['letterboxd','lidFp'],prediction:false,fingerprint:true,invalidatedAt:'2026-12-06T00:00:00.000Z'},
 {key:'lidLegacy',film:'film:legacy',ext:['letterboxd','lidLegacy'],prediction:true,fingerprint:true,legacyBody:true},
 {key:'lidBare',film:'film:bare',ext:['letterboxd','lidBare'],prediction:false,fingerprint:false},
 {key:'lidConflict',film:'film:c1',ext:['letterboxd','lidConflict'],prediction:true,fingerprint:true,second:'film:c2'},
 {key:'lidSpellOk',film:'film:so',ext:['letterboxd','lidSpellOk'],prediction:true,fingerprint:true,payloadFilm:'lidSpellOk'},
 {key:'lidSpellForeign',film:'film:sf',ext:['letterboxd','lidSpellForeign'],prediction:true,fingerprint:true,payloadFilm:'lidA'},
 {key:'lidSpellAbsent',film:'film:sa',ext:['letterboxd','lidSpellAbsent'],prediction:true,fingerprint:true,payloadFilm:'lidNobody'},
 {key:'lidUntrusted',film:'film:u',ext:['letterboxd','lidUntrusted'],prediction:true,fingerprint:true,trusted:0},
];
const others=Array.from({length:30},(_,i)=>({key:'lidX'+i,film:'film:x'+i,ext:['letterboxd','lidX'+i],prediction:true,fingerprint:true}));
const all=[...cases,...others];
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+[...all.map(c=>c.film),'film:c2'].filter((v,i,a)=>a.indexOf(v)===i).map(id=>`('${id}',1,'t','${T}')`).join(','));
for(const c of all)sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(c.film)},${q(c.ext[0])},${q(c.ext[1])},${c.trusted??1},0)`);
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:c2','letterboxd','lidConflict',0,0)");

let n=0;
function seed(c){
 const label='f'+(n++);
 let identity=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist',label],moodLabels:['calm'],execution:{pace:'slow'}});
 // G3 shape (`legacy_full_body`): the immutable stored body has NO hash of its own; its identity is the hash of the canonical body, the digest covers the stored bytes
 const legacyBodyIdentity=body=>{const {fingerprintHash:_own,...hashed}=body;const featuresJson=canonicalJson(hashed);return {fingerprintHash:sha256Hex(canonicalJson(hashed)),featuresJson,contentSha256:sha256Hex(featuresJson)};};
 const legacyIdentity=c.legacyBody?legacyBodyIdentity(JSON.parse(identity.featuresJson)):null;
 if(legacyIdentity)identity={...legacyIdentity};
 const body=JSON.parse(identity.featuresJson),promptVersion=3,invalidatedAt=c.invalidatedAt??null;
 const payload={filmId:c.payloadFilm??c.film,runId:null,fingerprintHash:identity.fingerprintHash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:'risk '+label,matchSignals:['a','b'],moodLabels:['tense']};
 const payloadJson=canonicalJson(payload),versionId=sha256Hex(payloadJson),eventId=c.film+':'+label;
 // legacy rows, keyed by the storage id
 if(c.prediction)sql(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(c.key)},1,'h','${identity.fingerprintHash}',2,1,3.5,'r2',${q(versionId)},'${T}',${q(payloadJson)})`);
 if(c.fingerprint)sql(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES (${q(c.key)},'${identity.fingerprintHash}',2,${promptVersion},NULL,${q(invalidatedAt)},'r2',${q(identity.contentSha256)},${q(JSON.stringify({...body,fingerprintHash:identity.fingerprintHash,fingerprintPromptVersion:promptVersion,invalidatedAt}))})`);
 // relational rows, keyed by film.id
 if(c.fingerprint){
  sql(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(c.film)},'${identity.fingerprintHash}',${q(identity.featuresJson)},${q(identity.contentSha256)},'${T}')`);
  sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q(c.film)},${q(eventId)},'${identity.fingerprintHash}',2,${promptVersion},'legacy_import','generated','${T}',${q(invalidatedAt)},'${T}')`);
 }
 if(c.prediction&&c.fingerprint){
  sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(c.film)},${q(versionId)},3.5,0.4,'medium',1,${q(sha256Hex('p'))},1,${q(eventId)},'${identity.fingerprintHash}',2,${q(payloadJson)},${q(sha256Hex(payloadJson))},'${T}')`);
  sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q(c.film)},'present',${q(versionId)},${q(eventId)},'${T}')`);
 }
}
for(const c of all)seed(c);

// a second alias of Film a (a trusted TMDB claim), a redirect and a retired holder, all through the one identity contract
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','555',1,0)");
sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:old',1,'old','${T}')`);
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:old','letterboxd','lidOld',1,0)");
sql(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','${T}')`);

const db=d1Standin(file);
const env={DB:db};
const repo=R.createFilmPredictionRepository(db);
const route={route:'film_id',token:'t1'};
const facade=createPredictionReadFacade({repository:repo,readRoute:async()=>route});
const oracle=await PD.derivedIndex({DB:d1Standin(file),BUCKET:null},mood);

// parity: a scoped read of a few keys equals the legacy whole-catalog entries of the same keys (the G3-shaped Film included: its body has no own hash, the row supplies it)
const wanted=['lidA','tmdb_101','lidFp','lidX7','lidLegacy'];
const before={...db.calls};
const read=await readViewEntries({env,facade,keys:wanted,moodFacet:mood});
for(const key of wanted){
 assert.equal(read.byKey[key].state,key==='lidFp'?'absent':'present',key);
 // KNOWN, REPORTED GAP (not papered over): a Film with a fingerprint and no prediction has no pointer, so no current generation is designated; the legacy index served that fingerprint, the relational
 // branch withholds it (`undesignated`) until a proven designation exists (G1/G5/P11). Parity holds for every Film whose current generation is designated.
 if(key==='lidFp'){assert.equal(read.byKey[key].entry,null);assert.equal(read.byKey[key].fingerprintState,'undesignated');assert.ok(oracle[key].fingerprint,'the legacy index does carry it');continue;}
 assert.deepEqual(read.byKey[key].entry,oracle[key],'parity of '+key);
}
assert.ok(read.byKey.lidLegacy.entry.fingerprintHash&&read.byKey.lidLegacy.entry.impactFeatures.fingerprintHash===read.byKey.lidLegacy.entry.fingerprintHash,'the hash of a legacy full body comes from the verified row');
assert.equal(read.route,'film_id');
// the cost follows the scope, not the catalog: identity through the one resolver (a bounded number of statements for these keys), ONE facade batch of four statements
const batches=db.calls.batches-before.batches,statements=db.calls.statements-before.statements;
assert.equal(batches,1,'one view batch for the scope');assert.ok(statements<=4+ 40,'identity plus the view batch stays a small constant for 5 keys: '+statements);

// two distinct aliases of one Film resolve to the same canonical Film and the Film is read once
const dual=await readViewEntries({env,facade,keys:['lidA','tmdb_555']});
assert.equal(dual.byKey.lidA.filmId,'film:a');assert.equal(dual.byKey.tmdb_555.filmId,'film:a');
assert.deepEqual(dual.byKey.lidA.entry,dual.byKey.tmdb_555.entry);
// contradictory spellings (a lid and a TMDB claim of different Films) are visible to the caller as two Films
const split=await readViewEntries({env,facade,keys:['lidA','tmdb_101']});assert.notEqual(split.byKey.lidA.filmId,split.byKey.tmdb_101.filmId);
// a retired/redirected holder resolves to the survivor, the redirect is reported
const redirected=await readViewEntries({env,facade,keys:['lidOld']});
assert.equal(redirected.byKey.lidOld.filmId,'film:a');assert.deepEqual(redirected.byKey.lidOld.redirectedFrom,['film:old']);

// typed negatives: a bare Film has no entry; an identity conflict is NOT a prediction conflict and not absence; proven absence of a claim is `unresolved`; a non-key is `unknown`
const neg=await readViewEntries({env,facade,keys:['lidBare','lidConflict','lidUntrusted','lidNobody','','tmdb_9','tmdb_tv:5','film:a']});
assert.deepEqual([neg.byKey.lidBare.state,neg.byKey.lidBare.entry],['absent',null]);
assert.equal(neg.byKey.lidConflict.state,'identity_conflict');assert.equal(neg.byKey.lidConflict.entry,null);
assert.equal(neg.byKey.lidUntrusted.state,'identity_conflict');
assert.deepEqual([neg.byKey.lidNobody.state,neg.byKey.lidNobody.reason],['unresolved','no_claim']);assert.equal(neg.byKey.tmdb_9.state,'unresolved');
for(const bad of ['','tmdb_tv:5','film:a']){assert.equal(neg.byKey[bad].state,'unknown',bad);assert.equal(neg.byKey[bad].reason,'not_a_storage_key',bad);}
assert.deepEqual(['lidA','tmdb_9','tmdb_0','tmdb_tv:1','a b','','film:x'].map(isStorageKey),[true,true,false,false,false,false,false]);

// a failing identity read is `unknown`, never absence
const brokenEnv={DB:{prepare:statement=>{if(/film_external_id|film_person/.test(statement))throw new Error('boom');return db.prepare(statement);},batch:list=>db.batch(list)}};
const broken=await readViewEntries({env:brokenEnv,facade,keys:['lidA']});
assert.equal(broken.byKey.lidA.state,'unknown');assert.ok(String(broken.byKey.lidA.reason).startsWith('identity_'),broken.byKey.lidA.reason);

// paging: the Films are read in pages of the facade allowance under ONE route observation, the whole candidate set is answered (here: pages of 7)
{
 const pages=[];
 const paged=createPredictionReadFacade({repository:{readViewFacts:async ids=>{pages.push(ids.length);return repo.readViewFacts(ids);}},readRoute:async()=>route});
 const keys=others.map(c=>c.key);
 const spy={route:paged.route,viewFacts:ids=>paged.viewFacts(ids)};
 const answer=await readViewEntries({env,facade:spy,keys,pageSize:7});
 assert.equal(Object.keys(answer.byKey).length,keys.length);assert.ok(keys.every(key=>answer.byKey[key].state==='present'));
 assert.deepEqual(pages,[7,7,7,7,2],'every Film is answered, in pages');
 let moves=0;
 const flipping=createPredictionReadFacade({repository:repo,readRoute:async()=>({route:'film_id',token:'t'+Math.floor(moves++/2)})});
 await assert.rejects(()=>readViewEntries({env,facade:{route:flipping.route,viewFacts:ids=>flipping.viewFacts(ids)},keys,pageSize:7}),/prediction_view_route_moved/);
}

// route discipline: a route that moves while the read runs, or is legacy, never serves an entry
const moving=createPredictionReadFacade({repository:{readViewFacts:async()=>{route.token='t2';return {};}},readRoute:async()=>route});
const moved=await readViewEntries({env,facade:moving,keys:['lidA']});
assert.deepEqual([moved.byKey.lidA.state,moved.byKey.lidA.reason,moved.byKey.lidA.entry],['unknown','route_moved',null]);
route.token='t1';route.route='legacy';
const legacy=await readViewEntries({env,facade,keys:['lidA']});
assert.equal(legacy.byKey.lidA.state,'unknown');assert.equal(legacy.byKey.lidA.entry,null,'no fallback to the legacy authority');
route.route='film_id';

// AIR-919 P1.2a (the delivered P17b contract): the historical payload spelling of an imported version is proved through the shared identity contract; one that resolves to another Film, or to none, is unproved
{
 const proofs=await readViewEntries({env,facade,keys:['lidSpellOk','lidSpellForeign','lidSpellAbsent']});
 assert.equal(proofs.byKey.lidSpellOk.state,'present','the spelling resolves to the owning Film');
 for(const key of ['lidSpellForeign','lidSpellAbsent']){assert.equal(proofs.byKey[key].state,'unknown',key);assert.equal(proofs.byKey[key].reason,'payload_film',key);assert.equal(proofs.byKey[key].entry,null,key);}
}

// the seam: legacy route selects nothing; film_id pins the token; the closing observation re-reads the route AND the identity read-sets
{
 let seamRoute={route:'legacy',token:'t'};
 const seam=createPredictionViewRead({facadeFor:()=>({route:async()=>seamRoute,viewFacts:ids=>facade.viewFacts(ids)}),recoveryFor:null});
 const legacyScope=await seam.select(env);
 assert.equal(legacyScope.legacy,true,'the default route selects the unchanged path');assert.equal(typeof legacyScope.read,'undefined','a legacy selection reads no relational fact');
 assert.equal(await legacyScope.still(),true);
 seamRoute={route:'legacy',token:'moved'};
 await assert.rejects(()=>legacyScope.still(),/prediction_view_route_moved/,'the legacy answer closes its original route observation too');
 seamRoute={route:'legacy',token:'t'};
 seamRoute={route:'film_id',token:'t1'};
 const scope=await seam.select(env);
 await assert.rejects(()=>scope.recovery(),/prediction_view_recovery_unproven/,'without canonical recovery facts the currency answer is unavailable, never "no recovery"');
 await scope.read(['lidA','lidX1'],mood);
 assert.equal(await scope.still(),true);
 // a claim moves AFTER the read (a new owner for lidX1's TMDB alias): the identity fence refuses though the route token did not move
 sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:x1','tmdb','999',1,0)");
 await assert.rejects(()=>scope.still(),/prediction_view_identity_moved/);
 // the route moving in the last awaited phase refuses too
 seamRoute={route:'film_id',token:'t1'};
 const again=await seam.select(env);await again.read(['lidX2'],mood);
 seamRoute={route:'film_id',token:'t9'};
 await assert.rejects(()=>again.still(),/prediction_view_route_moved/);
 seamRoute={route:'film_id',token:'t1'};
 // the provider boundary is explicit: coverage, readiness, a revision, the four functions; anything less is unproven. The adapter refuses a key it has no PROVED canonical owner for.
 const provider=(over={})=>({coverage:'canonical',ready:true,revision:'r1',deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'}),...over});
 const seamWith=over=>createPredictionViewRead({facadeFor:()=>({route:async()=>seamRoute,viewFacts:ids=>facade.viewFacts(ids)}),recoveryFor:async()=>provider(over)});
 for(const over of [{coverage:'legacy'},{coverage:undefined},{ready:false},{revision:''},{revision:undefined},{deniesPrediction:undefined},{materiallyStale:undefined},{observe:undefined}])
  await assert.rejects(async()=>(await seamWith(over).select(env)).recovery(),/prediction_view_recovery_unproven/,JSON.stringify(Object.keys(over)));
 const proved=await seamWith({}).select(env);
 const adapter=await proved.recovery();
 assert.throws(()=>adapter.deniesPrediction('lidA'),/prediction_view_recovery_unproven/,'no key was read yet: no proved owner');
 await proved.read(['lidA'],mood);
 assert.equal(adapter.deniesPrediction('lidA'),false);assert.equal(adapter.materiallyStale('lidA'),false);
 assert.equal(await proved.still(),true);
 // a moved observation refuses the closing fence
 let revision='r1';
 const moving=createPredictionViewRead({facadeFor:()=>({route:async()=>seamRoute,viewFacts:ids=>facade.viewFacts(ids)}),recoveryFor:async()=>provider({observe:async()=>({coverage:'canonical',ready:true,revision})})});
 const movingScope=await moving.select(env);await movingScope.recovery();await movingScope.read(['lidA'],mood);
 revision='r2';await assert.rejects(()=>movingScope.still(),/prediction_view_recovery_moved/);
 // a NEGATIVE identity fact (a key with no claim) is fenced too: a claim that appears after the read refuses
 seamRoute={route:'film_id',token:'t1'};
 const negative=await seam.select(env);const nAnswer=await negative.read(['lidNoClaim'],mood);
 assert.equal(nAnswer.byKey.lidNoClaim.state,'unresolved');
 sql(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:late',1,'late','"+T+"')");
 sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:late','letterboxd','lidNoClaim',1,0)");
 await assert.rejects(()=>negative.still(),/prediction_view_identity_moved/);
}
// The footer's set-wise identity (26 December 2026) is the SAME contract as the per-key resolution: every key, clean or not, answers the same state and Film, the view entries are equal, and identity movement
// during the request refuses. The set-wise statement only decides the clean and the unclaimed keys; everything unusual goes to the resolver.
{
 const film=(id,claims)=>{sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',1,'t','${T}')`);for(const [scheme,value,trusted=1,conflicting=0] of claims)sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting})`);};
 film('film:retired',[['letterboxd','lidRetired'],['tmdb','603']]);
 sql(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:retired','retire','lidRetired','603','77','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request','{}','${T}')`);
 sql(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r2','film:elsewhere','retire','lidGone','999','78','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request','{}','${T}')`);
 film('film:refuted',[['letterboxd','lidRefuted'],['tmdb','604']]);
 sql(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('${sha256Hex('refute')}','film:refuted','letterboxd_lid','lidRefuted','same_work','tmdb_movie','604','refutes','owner_action','owner_statement','${sha256Hex('root')}','owner','${T}','live','req1','${T}')`);
 film('film:pair',[['letterboxd','lidPair'],['tmdb','605']]);
 film('film:wide',Array.from({length:12},(_,i)=>['tmdb',String(700+i)]));
 film('film:shared',[['letterboxd','lidShared'],['tmdb','606']]);film('film:rival',[['tmdb','606',0,0]]);
 film('film:noscope',[['letterboxd','lidPlain']]);
 // A letterboxd_slug claim is never trusted by construction; it is reported, not refused, so it does not send a Film to the per-key resolver (28 December 2026: it did for every Film with a slug).
 film('film:slugged',[['letterboxd','lidSlug'],['tmdb','607'],['letterboxd_slug','a-slug',0,0]]);
 film('film:slug_twin',[['letterboxd','lidSlugTwin'],['letterboxd_slug','twin',0,1]]);film('film:slug_twin2',[['letterboxd_slug','twin',0,1]]);
 film('film:slug_crowd',[['letterboxd','lidCrowd'],['letterboxd_slug','crowd',0,1]]);for(let i=0;i<20;i++)film('film:crowd'+i,[['letterboxd_slug','crowd',0,1]]);
 const keys=['lidSlug','tmdb_607','lidSlugTwin','lidCrowd',...all.map(c=>c.key),'tmdb_555','lidOld','lidRetired','tmdb_603','lidRefuted','tmdb_604','lidPair','tmdb_605','tmdb_700','tmdb_711','lidShared','tmdb_606','lidPlain','lidMissing','tmdb_999999','tmdb_999','tmdb_tv:5','film:a','bad key'];
 const perKey=await resolveStorageKeys(env,keys),setWise=await resolveStorageKeysSetWise(env,keys);
 assert.deepEqual({...setWise.byKey},{...perKey.byKey},'the same typed answer for every key');
 for(const state of ['resolved','unresolved','identity_conflict','unknown'])assert.ok(Object.values(perKey.byKey).some(row=>row.state===state),'the parity set covers '+state);
 const plainEntries=await readViewEntries({env,facade,keys,moodFacet:mood}),setEntries=await readViewEntries({env,facade,keys,moodFacet:mood,setWise:true});
 assert.deepEqual({...setEntries.byKey},{...plainEntries.byKey},'the same view entries for every key');
 assert.equal(await closeIdentity(env,setEntries.captures),true);
 const decided=new Set(setWise.captures.filter(c=>c.setWise).flatMap(c=>c.keys));
 for(const key of ['lidSlug','tmdb_607','lidSlugTwin'])assert.ok(decided.has(key),key+' is decided set-wise despite its slug claim');
 assert.ok(!decided.has('lidCrowd'),'a slug value claimed by many Films stays with the resolver, which bounds its read-set');
 assert.ok(setWise.factless.has('film:noscope')&&!setWise.factless.has('film:b'),'only a Film without prediction rows is read as absent without a facts read');
 // pair ledgers: asserting and lifted rows are no refusal and are decided set-wise; every refusing shape stays with the resolver, with the same answer
 {
  const row=(filmId,lid,movie,polarity,route,method,{root=true,origin='live',supersedes=null,scope=null}={})=>{const key=sha256Hex(['ev',filmId,n++].join('|'));sql(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at) VALUES ('${key}','${filmId}','letterboxd_lid','${lid}','same_work','tmdb_movie','${movie}','${polarity}','${route}','${method}',${root?q(sha256Hex(key)):'NULL'},'x',${q(scope)},${q(supersedes)},${origin==='live'?q(T):'NULL'},'${origin}',${origin==='live'?'NULL,NULL':"'run-1','record-1'"},'req-${key}','${T}')`);return key;};
  const pairs={lidAsserts:'801',lidRestricts:'802',lidLifted:'803',lidOwnerRefutes:'804',lidPageRefutes:'805',lidSuperseded:'806',lidWithdrawn:'807'};
  for(const [lid,movie] of Object.entries(pairs))film('film:'+lid,[['letterboxd',lid],['tmdb',movie]]);
  row('film:lidAsserts','lidAsserts','801','asserts','ratings_diary','page_check');
  row('film:lidRestricts','lidRestricts','802','restricts','letterboxd_export_import','title_year_search');
  row('film:lidLifted','lidLifted','803','restricts','letterboxd_export_import','title_year_search');
  row('film:lidLifted','lidLifted','803','asserts','ratings_diary','page_check');
  row('film:lidOwnerRefutes','lidOwnerRefutes','804','refutes','owner_action','owner_statement');
  row('film:lidPageRefutes','lidPageRefutes','805','refutes','ratings_diary','page_check');
  const old=row('film:lidSuperseded','lidSuperseded','806','restricts','ratings_diary','title_year_search');
  row('film:lidSuperseded','lidSuperseded','806','asserts','ratings_diary','page_check',{supersedes:old});
  const gone=row('film:lidWithdrawn','lidWithdrawn','807','refutes','owner_action','owner_statement');
  row('film:lidWithdrawn','lidWithdrawn','807','refutes','owner_action','owner_statement',{scope:gone});
  const ledgerKeys=Object.entries(pairs).flatMap(([lid,movie])=>[lid,'tmdb_'+movie]);
  const one=await resolveStorageKeys(env,ledgerKeys),many=await resolveStorageKeysSetWise(env,ledgerKeys);
  assert.deepEqual({...many.byKey},{...one.byKey},'the same typed answer for every ledger shape');
  assert.equal(one.byKey.lidAsserts.state,'resolved');assert.equal(one.byKey.lidRestricts.state,'identity_conflict');
  const setKeys=new Set(many.captures.filter(c=>c.setWise).flatMap(c=>c.keys));
  for(const lid of ['lidAsserts','lidLifted','lidSuperseded','lidWithdrawn'])assert.ok(setKeys.has(lid)&&setKeys.has('tmdb_'+pairs[lid]),lid+' is decided set-wise');
  for(const lid of ['lidRestricts','lidOwnerRefutes','lidPageRefutes'])assert.ok(!setKeys.has(lid),lid+' stays with the resolver');
  assert.equal(await closeIdentity(env,many.captures),true,'unchanged facts close cleanly, set-wise and resolver captures alike');
  // a later refutation of a clean pair is identity movement
  row('film:lidAsserts','lidAsserts','801','refutes','owner_action','owner_statement');
  await assert.rejects(()=>closeIdentity(env,many.captures),/prediction_view_identity_moved/);
 }
 // movement of a set-wise answer refuses: an unclaimed key gets a claim, and a clean Film gets a rival
 const late=await resolveStorageKeysSetWise(env,['lidAppears','lidPlain']);
 film('film:appears',[['letterboxd','lidAppears']]);
 await assert.rejects(()=>closeIdentity(env,late.captures),/prediction_view_identity_moved/);
 const rivalled=await resolveStorageKeysSetWise(env,['lidPlain']);
 film('film:plain_rival',[['letterboxd','lidPlain',0,0]]);
 await assert.rejects(()=>closeIdentity(env,rivalled.captures),/prediction_view_identity_moved/);
}
// the pure layout: no facts, no entry; an undesignated fingerprint contributes nothing
assert.equal(viewEntryOf(null),null);assert.equal(viewEntryOf({prediction:null,fingerprint:null}),null);
assert.equal(viewEntryOf({prediction:null,fingerprint:{fingerprintHash:'x',features:{}},fingerprintState:'undesignated'}),null);
assert.deepEqual(Object.keys((await resolveStorageKeys(env,[])).byKey),[]);
await closeIdentity(env,[]);

console.log('Prediction view reader: scoped entries equal the legacy whole-catalog oracle for the same keys (a legacy full body without its own hash included), identity goes through the one existing contract and is re-observed after composition, aliases, redirects, identity conflicts, proven absence and failing reads are typed, pages keep the whole answer under one route observation, a moved or legacy route serves nothing');
