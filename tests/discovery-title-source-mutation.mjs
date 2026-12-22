import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-721: mutation check of the Discovery title proof and its canonical localization source (src/discovery.js movieTitleSource, src/canonical-discovery-admission-producer.js). Each mutant is a copy of src/ with ONE rule removed or inverted;
// tests/discovery-title-source.mjs, pointed at the copy with DISCOVERY_ADM_SRC, must fail. A surviving mutant is a rule no test depends on; a mutant that does not load is BROKEN. The copies live outside the repository tree.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';

const MUTANTS=[
 ["a title is called Russian without any translation entry","discovery.js","const hit=(movie?.translations?.translations||[]).some(","const hit=true||(movie?.translations?.translations||[]).some("],
 ["any translation language counts","discovery.js","item?.iso_639_1==='ru'&&typeof item?.data?.title","typeof item?.data?.title"],
 ["the proof is not bound to the title value","discovery.js","&&item.data.title.trim()===title);",");"],
 ["an unchanged value gets a new observation time","discovery.js","observedAt:kept||now()","observedAt:now()"],
 ["a stale proof survives a title it no longer proves","discovery.js","if(titleSource)record.titleSource=titleSource;else delete record.titleSource;","if(titleSource)record.titleSource=titleSource;"],
 ["a record of another source is accepted","canonical-discovery-admission-producer.js","record.source!=='tmdb'||",""],
 ["another language is accepted","canonical-discovery-admission-producer.js","record.language!=='ru'||",""],
 ["an assumed basis is accepted","canonical-discovery-admission-producer.js","record.languageBasis!=='explicit'||",""],
 ["a proof for another value is accepted","canonical-discovery-admission-producer.js","record.languageValue!==value||",""],
 ["a Latin text declared Russian is accepted","canonical-discovery-admission-producer.js","||!RUSSIAN_TEXT.test(value))return null;",")return null;"],
 ["a proof without an observation time is accepted","canonical-discovery-admission-producer.js","if(typeof record.observedAt!=='string'||Number.isNaN(Date.parse(record.observedAt)))return null;",""],
 ["the localization unit is never run","canonical-discovery-admission-producer.js","else await localize(input.tmdbId);}","else await Promise.resolve(input.tmdbId);}"],
 ["the reconcile registry has no localization unit","canonical-discovery-admission-producer.js",",filmLocalizationProjectionOperation({replan:localizationReplan,now:clockOf(now)})",""],
 ["the evidence is not the committed current row","canonical-discovery-admission-producer.js","const row=await currentAdmission(database(env),tmdbId);\n if(!row)return {state:'none',receipt:false};","const row={tmdb_id:tmdbId,payload_json:'{}',generation:0};"],
 ["the write is source-only","canonical-discovery-admission-producer.js","return applyFilmLocalizationProjection(env,{origin","return applySourceOnly(env,{origin"],
 ["the source is recorded under another name","canonical-discovery-admission-producer.js","source:'discovery',value:proof.languageValue","source:'epg',value:proof.languageValue"],
 ["the observation time is the write clock","canonical-discovery-admission-producer.js","observedAt:proof.observedAt};","observedAt:at};"],
 ["the explicit language is dropped from the provenance","canonical-discovery-admission-producer.js","language:proof.language,languageBasis:proof.languageBasis,languageValue:proof.languageValue}","language:proof.language}"],
 ["the localized title is written as the original","canonical-discovery-admission-producer.js","title:titleSource?original:localized","title:localized"],
 ["the catch-up takes unproven historical admissions","canonical-discovery-admission-producer.js","json_extract(a.payload_json,'$.titleSource.languageBasis')='explicit' AND","json_extract(a.payload_json,'$.titleSource.languageBasis') IS NOT NULL AND"],
 ["the catch-up reselects a settled obligation","canonical-discovery-admission-producer.js","AND NOT EXISTS (SELECT 1 FROM film_localization_source s","AND EXISTS (SELECT 1 FROM film_localization_source s"],
 ["an observation that is not newer is not treated as settled","canonical-discovery-admission-producer.js","s.observed_at>=json_extract(a.payload_json,'$.titleSource.observedAt')","s.observed_at>json_extract(a.payload_json,'$.titleSource.observedAt')"],
 ["the catch-up selects a Latin text declared Russian","canonical-discovery-admission-producer.js","AND json_extract(a.payload_json,'$.titleSource.languageValue') GLOB '*[а-яёА-ЯЁ]*'","AND json_extract(a.payload_json,'$.titleSource.languageValue') IS NOT NULL"],
 ["the catch-up selects another proof source","canonical-discovery-admission-producer.js","json_extract(a.payload_json,'$.titleSource.source')='tmdb' AND ","json_extract(a.payload_json,'$.titleSource.source') IS NOT NULL AND "],
 ["the commit-time source fence is not written","film-localization-projection.js","if(witness)statements.push(witnessStatement(witness,id));","void witness;"],
 ["the localization unit ignores the deadline reserve","canonical-discovery-admission-producer.js","const tight=()=>Number.isFinite(deadline)&&Date.now()>=deadline-LOCALIZATION_RESERVE_MS;","const tight=()=>false;"],
 ["the fence does not bind the observation key","film-localization-projection.js","observation_key IS ?","(observation_key IS ? OR 1=1)"],
 ["the fence does not bind the canonical identity","film-localization-projection.js","canonical_identity=?","(canonical_identity=? OR 1=1)"],
 ["the fence does not bind the stored title","film-localization-projection.js","json_extract(payload_json,'$.title')=?","(json_extract(payload_json,'$.title')=? OR 1=1)"],
 ["the fence does not bind the proof source","film-localization-projection.js","json_extract(payload_json,'$.titleSource.source')='tmdb'","(json_extract(payload_json,'$.titleSource.source')='tmdb' OR 1=1)"],
 ["the catch-up position never advances past what it examined","canonical-discovery-admission-producer.js","if(!completed||read.full)return attempted??read.from;","return read.from;"],
 ["the catch-up skips candidates it did not attempt","canonical-discovery-admission-producer.js","if(!completed||read.full)return attempted??read.from;","if(!completed||read.full)return read.end;"],
 ["the catch-up never wraps","canonical-discovery-admission-producer.js","return read.exhausted?'':read.end;\n}","return read.end;\n}"],
 ["the catch-up position is isolate-local only","canonical-discovery-admission-producer.js","if(row&&typeof row.after==='string')return {after:row.after,revision:Number(row.revision),durable:true};","/* durable position ignored */"],
 ["the catch-up window ignores the stored order","canonical-discovery-admission-producer.js","SELECT tmdb_id FROM discovery_admission WHERE media_kind='movie' AND tmdb_id>? ORDER BY tmdb_id LIMIT ?","SELECT tmdb_id FROM discovery_admission WHERE media_kind='movie' AND CAST(tmdb_id AS INTEGER)>CAST(? AS INTEGER) ORDER BY CAST(tmdb_id AS INTEGER) LIMIT ?"],
 ["the catch-up selects a stored title that differs from the proof","canonical-discovery-admission-producer.js"," AND trim(json_extract(a.payload_json,'$.title'))=json_extract(a.payload_json,'$.titleSource.languageValue')",""],
 ["the catch-up accepts a non-ISO observation time","canonical-discovery-admission-producer.js"," AND strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(a.payload_json,'$.titleSource.observedAt'))=json_extract(a.payload_json,'$.titleSource.observedAt')",""],
 ["the catch-up accepts another canonical identity","canonical-discovery-admission-producer.js"," AND a.canonical_identity='tmdb:'||a.tmdb_id",""],
 ["the admission limit ignores non-terminal outcomes","canonical-discovery-admission-producer.js","if(late()||attempts>=admitLimit){","if(late()||out.applied+out.noop+out.refused+out.failed>=admitLimit){"],
 ["every non-noop film outcome counts as applied","canonical-discovery-admission-producer.js","else if(result.state==='applied')out.applied++;else out.unsettled=(out.unsettled||0)+1;","else out.applied++;"],
 ["the repair skips its pins","discovery-title-proof-repair.js","if(pins.generation!==target.generation||pins.payloadDigest!==target.payloadDigest)return","if(false)return"],
 ["the repair does not require pins","discovery-title-proof-repair.js","if(!pinsValid(pins))return {...out","if(false)return {...out"],
 ["the repair does not pin the holder Film","discovery-title-proof-repair.js","pins.filmId!==target.filmId||pins.admissionFilmId!==target.admissionFilmId||pins.canonicalIdentity!==target.canonicalIdentity||",""],
 ["the repair accepts moved content","discovery-title-proof-repair.js","||pins.baseDigest!==target.baseDigest)return","){}if(false)return"],
 ["the repair calls the provider again for a stored proof","discovery-title-proof-repair.js","if(!target.hasProof){","if(true){"],
 ["the repair accepts any stored proof","discovery-title-proof-repair.js","proof.observedAt===pins.plannedObservedAt&&",""],
 ["the repair spends the provider request before the lease check","discovery-title-proof-repair.js","try{await assertTitleProofLease(env,lease);}catch","try{}catch"],
 ["the projection commit is not bound to the proof","discovery-title-proof-repair.js",",expect:{generation,observedAt:pins.plannedObservedAt,languageValue:target.title,filmId:pins.filmId,admissionFilmId:pins.admissionFilmId,canonicalIdentity:pins.canonicalIdentity}",""],
 ["the projection unit ignores the bound generation","canonical-discovery-admission-producer.js","if(Number(row.generation)!==expect.generation||","if("],
 ["the repair claims done without a readback","discovery-title-proof-repair.js","if(exact&&(done.state==='applied'||done.state==='noop'))return","if(true)return"],
 ["the lease check accepts a lease nobody holds","discovery-authority.js","if(!live||live.id!==lease.id||!(live.expiresAt>nowMs()))throw failed('discovery_lease');","void live;"],
 ["the wrapper keeps the lease","discovery-title-proof-repair.js","try{await releaseLease(env,taken.lease);released=true;}","try{released=true;}"],
 ["the projection unit ignores the pinned holder Film","canonical-discovery-admission-producer.js","if(expect&&expect.filmId!==undefined&&unit.id!==expect.filmId)return","if(false)return"],
 ["the projection unit ignores the admission identity","canonical-discovery-admission-producer.js","if((expect.admissionFilmId!==undefined&&row.film_id!==expect.admissionFilmId)||(expect.canonicalIdentity!==undefined&&row.canonical_identity!==expect.canonicalIdentity))return","if(false)return"],
 ["the readback ignores the pinned holder","discovery-title-proof-repair.js","if(after.filmId!==pins.filmId||after.admissionFilmId","if(after.admissionFilmId"],
 ["the readback accepts any later observation","discovery-title-proof-repair.js","String(item.observed_at)===pins.plannedObservedAt);","String(item.observed_at)>=pins.plannedObservedAt);"],
 ["a superseding observation is reported as done","discovery-title-proof-repair.js","if(!exact&&after.sources.some(","if(false&&after.sources.some("],
 ["a spent observation is observed again","discovery-title-proof-repair.js","else if(resume&&resume.spent)return","else if(false)return"],
 ["carried evidence is not validated","discovery-title-proof-repair.js","if(!authorized(carried,pins)||carried.languageValue!==target.title)return","if(false)return"],
 ["carried evidence is ignored","discovery-title-proof-repair.js","if(resume&&resume.proof){","if(false){"],
 ["the repair accepts another film's detail","discovery-title-proof-repair.js","if(String(movie?.id)!==out.tmdbId)return","if(false)return"],
 ["the repair rewrites a stored proof","discovery-authority.js"," AND json_extract(payload_json,'$.titleSource') IS NULL\";","\";"],
 ["the proof write keeps the old generation","discovery-authority.js","json(?)), generation=? WHERE film_id=? AND state='current' AND media_kind='movie' AND tmdb_id=? AND canonical_identity=? AND generation=?","json(?)), generation=generation+0*? WHERE film_id=? AND state='current' AND media_kind='movie' AND tmdb_id=? AND canonical_identity=? AND generation=?"],
];

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'discovery-adm-mutants-'));
try{
 const sources=new Map();
 const text=file=>{if(!sources.has(file))sources.set(file,fs.readFileSync(path.join('src',file),'utf8'));return sources.get(file);};
 for(const [name,file,from] of MUTANTS)assert.equal(text(file).split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in src/'+file);
 // One shared template database (the whole migration chain), built once.
 const template=path.join(dir,'template.sqlite');
 const chain=fs.readdirSync('migrations').filter(file=>/^\d{4}_.*\.sql$/.test(file)).sort();
 assert.equal(sqliteSync(['-bail',template],{input:chain.map(file=>fs.readFileSync('migrations/'+file,'utf8')).join('\n'),encoding:'utf8',maxBuffer:1<<26}).status,0);
 sqliteSync(['-bail',template],{input:"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",encoding:'utf8'});
 const run=(env)=>new Promise(resolve=>{
  const child=spawn(process.execPath,['tests/discovery-title-source.mjs'],{env:{...process.env,DISCOVERY_ADM_TEMPLATE:template,...env},stdio:['ignore','ignore','pipe']});
  let err='';child.stderr.on('data',chunk=>{err+=chunk;});
  child.on('close',code=>{assert.ok(!/SyntaxError|ReferenceError|ERR_MODULE_NOT_FOUND/.test(err),'broken mutant '+JSON.stringify(env)+': '+err.slice(0,300));resolve(code);});
 });
 assert.equal(await run({}),0,'the unmutated test passes');
 const queue=MUTANTS.map(([name,file,from,to],index)=>{
  const copy=path.join(dir,'src'+index);
  fs.cpSync('src',copy,{recursive:true});
  fs.writeFileSync(path.join(copy,file),text(file).replace(from,()=>to));
  return {name,env:{DISCOVERY_ADM_SRC:copy}};
 });
 const survivors=[];
 await Promise.all(Array.from({length:4},async()=>{while(queue.length){const item=queue.shift();const code=await run(item.env);fs.rmSync(item.env.DISCOVERY_ADM_SRC,{recursive:true,force:true});if(code===0)survivors.push(item.name);}}));
 assert.deepEqual(survivors,[],'mutants that no test kills: '+survivors.join(', '));
 console.log('discovery-title-source-mutation: ok ('+MUTANTS.length+' mutants killed)');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
