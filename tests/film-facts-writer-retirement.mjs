import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-956 / ADR 0241 decision 10: retirement of the film_facts Film-creating branch, on the sqlite3-CLI D1 stand-in.
// Code search: no producer path calls writeFilmFacts without requireExisting; the writer itself always fail-closes a missing Film.
// Real schema: a missing target is refused with no receipt and no row; an admitted Film is still writable. mutateFilm remains a minting owner.
// No Worker, R2, D1 or Cloudflare access. No Watchlist edit, flag or production write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {writeFilmFacts} from '../src/canonical-film-writers.js';
import {applyFilmFacts,prePlanFilmFacts} from '../src/canonical-producer-adapters.js';
import {applyEpgUnits,planEpgUnits} from '../src/canonical-epg-producer.js';
import {planFilmWrite,dispatch} from '../src/canonical-producers.js';
import {mutateFilm} from '../src/canonical-mutations.js';

const strip=text=>text.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'');
const walk=(dir,ext)=>fs.readdirSync(dir,{recursive:true}).filter(name=>String(name).endsWith(ext)).map(name=>path.join(dir,String(name)));
const sources=walk('src','.js');

const writer=strip(fs.readFileSync('src/canonical-film-writers.js','utf8'));
assert.ok(writer.includes("if(!snapshot.film)throw failed('film_person_precondition')"),'writeFilmFacts always pre-checks a missing Film');
assert.ok(!writer.includes('requireExisting===true&&!snapshot.film'),'the pre-check is not opt-in');
assert.ok(writer.includes("statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?)'),[id]])"),'the batch always asserts the Film exists');
assert.ok(!writer.includes('SPELLED_TMDB'),'the mint uniqueness predicate is gone');
assert.ok(!/if\(input\.requireExisting===true\)statements\.push\(\[fenced\.assertSql\('EXISTS \(SELECT 1 FROM film WHERE id=\?\)'/.test(writer),'the in-batch EXISTS is not gated on the option');

const adapter=strip(fs.readFileSync('src/canonical-producer-adapters.js','utf8'));
assert.ok(adapter.includes("if(!snapshot.film)throw failed('film_person_precondition')"),'prePlanFilmFacts always refuses a missing Film before a receipt');
assert.match(adapter,/writeFilmFacts\(env,\{\.\.\.found\.input,requireExisting:true/);
assert.match(adapter,/writeFilmFacts\(env,\{\.\.\.input,requireExisting:true,requestId/);

const epg=strip(fs.readFileSync('src/canonical-epg-producer.js','utf8'));
assert.ok(epg.includes('}else input=fenceEpgFilmFacts(input);'),'applyEpgUnits always stamps a non-release unit');
assert.ok(epg.includes('if(!unit.release)return fenceEpgFilmFacts(unit.input);'),'epgReplan always stamps a non-release unit');
assert.ok(!epg.includes('const fence=requireExisting===true'),'the minting default fence flag is gone');

const plan=strip(fs.readFileSync('src/canonical-producers.js','utf8'));
assert.match(plan,/planFilmWrite[\s\S]*requireExisting:true/);

const workflow=fs.readFileSync('src/canonical-producer-workflow.js','utf8');
assert.ok(workflow.includes('applyOptions:{requireExisting:true}'),'live Producer still stamps the option');

for(const file of sources){
 const text=strip(fs.readFileSync(file,'utf8'));
 let index=0;
 while((index=text.indexOf('writeFilmFacts(',index))>=0){
  const before=text.slice(Math.max(0,index-40),index);
  if(/function\s*$/.test(before)){index+=15;continue;}
  const window=text.slice(index,index+500);
  assert.ok(/requireExisting:\s*true/.test(window),file+' calls writeFilmFacts without requireExisting:true: '+window.slice(0,180));
  index+=15;
 }
}

const mutations=strip(fs.readFileSync('src/canonical-mutations.js','utf8'));
assert.ok(mutations.includes("if(input.requireExisting===true)statements.push("),'mutateFilm keeps an opt-in requireExisting; it is not this retirement');

const invertedFixtures=[
 'tests/film-enrichment-d0-boundary.mjs',
 'tests/film-enrichment-d1-measurement.mjs',
 'tests/film-enrichment-d3-measured-writer.mjs',
 'tests/film-person-e6-measure.mjs',
 'tests/canonical-producer-chain.mjs',
];
for(const file of invertedFixtures){
 const text=fs.readFileSync(file,'utf8');
 assert.match(text,/INSERT (OR IGNORE )?INTO film \(id,contract_version/,file+' inverted mint fixture must seed an existing Film');
}

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s11a-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function open(){
 const file=path.join(root,'r-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 return file;
}
const envOf=file=>({DB:d1Standin(file)});
const code=expected=>error=>error.code===expected;
const T='2026-11-11T10:00:00.000Z';
const ID='film:tmdb:956';
const facts=(over={})=>({id:ID,expectedRevision:0,at:T,requestId:'req-s11a',film:{contractVersion:1,originalTitle:'S11a',source:'tmdb'},...over});

{
 const file=open(),env=envOf(file);
 await assert.rejects(()=>writeFilmFacts(env,facts()),code('film_person_precondition'));
 assert.equal(env.DB.calls.batches,0);
 assert.equal(rows(file,"SELECT COUNT(*) n FROM film WHERE id='"+ID+"'")[0].n,0);
 await assert.rejects(()=>prePlanFilmFacts(env,{input:facts(),requestId:'req-s11a'}),code('film_person_precondition'));
 await assert.rejects(()=>applyFilmFacts(env,{origin:'epg',event:'run-s11a',input:facts(),now:()=>T}),code('film_person_precondition'));
 assert.equal(rows(file,'SELECT COUNT(*) n FROM canonical_write_receipt')[0].n,0,'no receipt for a missing Film');
 const missing=await applyEpgUnits(env,{plan:planEpgUnits({runId:'s11a',at:T,films:[{id:ID,facts:{film:{contractVersion:1,originalTitle:'S11a',source:'tmdb'}}}]}),now:()=>T});
 assert.equal(missing.counts.failed,1);
 assert.equal(missing.failures[0].code,'film_person_precondition');
 assert.equal(rows(file,"SELECT COUNT(*) n FROM film WHERE id='"+ID+"'")[0].n,0);
}

{
 const file=open(),env=envOf(file);
 const minted=await mutateFilm(env,{id:ID,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Minted'}});
 assert.equal(minted.revision,1,'mutateFilm remains a minting owner');
 assert.equal(rows(file,"SELECT COUNT(*) n FROM film WHERE id='"+ID+"'")[0].n,1);
 const written=await writeFilmFacts(env,facts({expectedRevision:1}));
 assert.equal(written.written,true,'an admitted Film is writable');
 assert.equal(rows(file,"SELECT original_title FROM film WHERE id='"+ID+"'")[0].original_title,'S11a');
 const planned=planFilmWrite({id:ID,at:T,requestId:'plan-s11a',film:{contractVersion:1,originalTitle:'From plan',source:'tmdb'},revisions:{[ID]:2}});
 assert.equal(planned.calls[0].input.requireExisting,true);
 const dispatched=await dispatch(env,planned);
 assert.equal(dispatched.executed,true);
 assert.equal(rows(file,"SELECT original_title FROM film WHERE id='"+ID+"'")[0].original_title,'From plan');
}

console.log('film-facts-writer-retirement: ok');
