import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-662 / ADR 0218 D1: mutation check of the projection-aware localization writer. Each mutant is a copy of src/film-localization-projection.js with ONE
// safety rule removed or inverted; tests/film-localization-projection.mjs, pointed at the mutant through FILM_PROJECTION_MODULE, must FAIL on it.
// Mutants are written OUTSIDE the repository tree (a temporary directory, removed afterwards), with the relative imports turned into absolute file URLs.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const SOURCE='src/film-localization-projection.js';
const LEAF_SOURCE='src/film-owner-evidence.js';
const LEAF='leaf';
const source=fs.readFileSync(SOURCE,'utf8');
const leafSource=fs.readFileSync(LEAF_SOURCE,'utf8');
const MUTANTS=[
 ['the owner-review token is not asserted in the batch',' statements.push(...ownerTokenStatements(token));\n',''],
 ['a moved owner token is not named',"if(again.digest!==token.digest)throw failed('localization_owner_moved',error);",''],
 ['the generation of a consumed row is not asserted',"AND generation<>?)`),[...token.links,token.generation]]);","AND 0)`),[...token.links,token.generation]]);",LEAF],
 ['the redirect closure is not asserted',"out.push([assertSql(`NOT EXISTS (SELECT 1 FROM film_redirect WHERE to_film_id IN (${marks(token.links)}) AND from_id NOT IN (${marks(token.links)}))`),[...token.links,...token.links]]);",'',LEAF],
 ['an ancestor leaving the closure is not asserted',"if(ancestors.length)out.push(","if(false)out.push(",LEAF],
 ['conflicting owner values choose one',"if(owners.length>1)return {kind:'held'","if(false)return {kind:'held'"],
 ['an owner value is not materialized',"return wanted({dimension:'localization',status:'reviewed',source:'owner'","return {kind:'match',effective};wanted({dimension:'localization',status:'reviewed',source:'owner'"],
 ['a protected row of another owner value is overwritten',"if(ROW.strong(row))return row.value===value?{kind:'match',effective}:{kind:'held',reason:'protected_row_differs',effective};","if(false)return {kind:'match',effective};"],
 ['a protected row is overwritten by the automatic winner',"if(ROW.strong(row))return {kind:'held',reason:'protected_row_differs',effective};","if(false)return {kind:'held',reason:'protected_row_differs',effective};"],
 ['a moved resolver input is not detected',"if(canonicalJson(projectionInputs(snapshot,token,input.sources,bound))!==canonicalJson(input.inputs))return {...base,state:'moved'};",''],
 ['a stale source is an exact proof',"const exact=replays.length===input.sources.length&&projection.kind==='match';","const exact=projection.kind==='match';"],
 ['a superseded source repairs the projection under this identity',"if(stale.length||!write.length)return {...base,state:'superseded'};",""],
 ['an owner projection is protected like an independent owner row',"const row=projected?null:stored;","const row=stored;"],
 ['an owner projection is an owner input',"const view=projected?{...snapshot,dimensions:{...snapshot.dimensions,localization:null}}:snapshot;","const view=snapshot;"],
 ['an owner projection cannot be replaced by the SQL guard',"+\" OR (CASE WHEN json_valid(film_dimension.provenance_json) THEN json_extract(film_dimension.provenance_json,'$.projection') END)='\"+OWNER_PROJECTION+\"' AND film_dimension.authority='owner'\";",";"],
 ['the owner projection carries no marker',"provenance:{authority:'owner',projection:OWNER_PROJECTION,entries}","provenance:{authority:'owner',entries}"],
 ['the proof omits the owner token',"owner:token.digest,","owner:null,"],
 ['the proof omits the other sources',"stored,same,others,legacy};","stored,same,others:[],legacy};"],
 ['the proof omits the stored same-source row',"stored,same,others,legacy};","stored,same:[],others,legacy};"],
 ['the legacy candidate omits its version and provenance',"legacy=row&&row.status==='provisional'&&row.value&&row.source&&!RESERVED.has(row.source)&&!snapshot.sources.some(item=>item.source===row.source)&&!names.has(row.source)?{source:row.source,value:row.value,sourceVersion:row.source_version??null,provenance:row.provenance_json??null,observedAt:row.updated_at}:null;","legacy=row&&row.status==='provisional'&&row.value&&row.source&&!RESERVED.has(row.source)&&!snapshot.sources.some(item=>item.source===row.source)&&!names.has(row.source)?{source:row.source,value:row.value,observedAt:row.updated_at}:null;"],
 ['the proof omits the stored reviewed row',"owner:token.digest,stored,same,","owner:token.digest,stored:null,same,"],
 ['a held projection is written',"if(plan.state==='held')return {id,revision:snapshot.revision,written:false,held:true,","if(false)return {id,revision:snapshot.revision,written:false,held:true,"],
 ['a replay with other content is accepted',"throw failed('localization_replay_mismatch');","skipped.push({field:'source:'+item.source,reason:'replay'});replays.push(item.source);continue;"],
 ['an older observation is written','if(row&&!(observedAt>row.observed_at)){skipped.push','if(false){skipped.push'],
 ['a nothing-to-write call opens a batch',"if(plan.state!=='write')return {id,revision:snapshot.revision,written:false,reason:plan.state==='exact'","if(false)return {id,revision:snapshot.revision,written:false,reason:plan.state==='exact'"],
 ['an absent Film reaches the batch',"if(!snapshot.film)throw failed('film_person_precondition');\n const token","const token"],
 ['a legacy candidate is lost when its row is replaced',"if(legacy){statements.push([ROW.legacySourceInsert,[id,legacy.source,legacy.value,legacy.sourceVersion,legacy.provenance,requestId,legacy.observedAt,at]]);changes.push('source:'+legacy.source+':preserved');}","if(legacy){}"],
 ['a legacy candidate that cannot be recorded is replaced anyway',"if(legacy&&!legacy.lossless)return {...base,state:'held',held:{reason:'legacy_candidate_not_preservable'}};",""],
 ['a legacy candidate without a version is recorded',"if(!observedAt||!version)return {lossless:false,source:row.source};","if(!observedAt)return {lossless:false,source:row.source};"],
 ['an owner projection is the only thing the writer replaces only when marked',"const projected=isOwnerProjection(stored);","const projected=false;"],
 ['a non-authoritative owner domain is trusted',"if(!marker||marker.mode!=='d1'||(marker.writes!=='open'&&marker.writes!=='held'))","if(!marker)",LEAF],
];
for(const [name,from,,where] of MUTANTS)assert.equal((where===LEAF?leafSource:source).split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in '+(where===LEAF?LEAF_SOURCE:SOURCE));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'film-projection-mutants-'));
const absolute=text=>text.replace(/from '\.\/([^']+)'/g,(_,file)=>"from '"+pathToFileURL(path.resolve('src',file)).href+"'");
const run=env=>new Promise(resolve=>{
 const child=spawn(process.execPath,['tests/film-localization-projection.mjs'],{env:{...process.env,...env},stdio:['ignore','ignore','pipe']});
 let err='';child.stderr.on('data',chunk=>{err+=chunk;});
 // a mutant that does not even load is a broken mutant, not a killed one
 child.on('close',code=>{assert.ok(!/SyntaxError|ReferenceError|ERR_MODULE_NOT_FOUND/.test(err),'broken mutant '+JSON.stringify(env)+': '+err.slice(0,300));resolve(code);});
});
try{
 const control=path.join(dir,'control.mjs');
 fs.writeFileSync(control,absolute(source));
 assert.equal(await run({FILM_PROJECTION_MODULE:control}),0,'the unmutated copy passes');
 const queue=MUTANTS.map(([name,from,to,where],index)=>{
  const file=path.join(dir,'mutant'+index+'.mjs');
  if(where===LEAF){
   // a mutant of the owner-evidence leaf: the projection copy imports the mutated leaf copy instead of the real one
   const leaf=path.join(dir,'leaf'+index+'.mjs');
   fs.writeFileSync(leaf,absolute(leafSource).replace(from,()=>to));
   fs.writeFileSync(file,absolute(source).replace(pathToFileURL(path.resolve('src','film-owner-evidence.js')).href,pathToFileURL(leaf).href));
  }else fs.writeFileSync(file,absolute(source).replace(from,()=>to));
  return {name,env:{FILM_PROJECTION_MODULE:file}};
 });
 const survivors=[];
 await Promise.all(Array.from({length:4},async()=>{while(queue.length){const item=queue.shift();if(await run(item.env)===0)survivors.push(item.name);}}));
 assert.deepEqual(survivors,[],'mutants that no test kills: '+survivors.join(', '));
 console.log('film-localization-projection-mutation: ok ('+MUTANTS.length+' mutants killed)');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
