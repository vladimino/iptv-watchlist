import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-900 (ADR 0246 G1, offline preparation): the dormant G1 operator scripts/personal-g1-window-production.mjs on scratch SQLite built from the REAL chain 0001..0072.
// Nothing here touches production. Production consumes ONLY the admitted numbered file: this test places the tentative candidate bytes as `migrations/0073_*.sql` in a SCRATCH tree
// (never in the repository) and proves: the repository without a numbered file refuses `not_admitted` with zero writes; wrong bytes and a changed dependency pin refuse with zero
// writes; schema and capture are ONE atomic batch guarded by the Watchlist authority (d1/open at the pinned generation) and the pointer version; every interleaving immediately
// before the batch aborts it cleanly; every lost-reply, unreadable-readback and mismatch case is `write_uncertain` and never retried; schema-without-capture is reported, never adopted.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Op from '../scripts/personal-g1-window-production.mjs';
import {buildG1Candidate,G1_CARRIERS} from '../scripts/personal-g1-candidate.mjs';
import {createHash} from 'node:crypto';
import {buildV72Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-personal-g1-window-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);};
const raw=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<27});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<27});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.ok(Number(names.at(-1).slice(0,4))>=72&&names.includes('0072_'+names.find(n=>n.startsWith('0072_')).slice(5)),'the 0072 predecessor is in the chain; later unrelated numbered migrations do not invalidate this fixture (it is built from 0001..0072 only)');
const chain=upTo=>names.filter(name=>Number(name.slice(0,4))<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const base72=path.join(root,'base72.sqlite');sqlite(base72,chain(72));
const base71=path.join(root,'base71.sqlite');sqlite(base71,chain(71));
let copies=0;
const NOW=Date.parse('2026-12-09T10:00:00.000Z');
const at=minute=>new Date(NOW+minute*60000).toISOString();
const clockAt=ms=>()=>ms;
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const filmsOf=lids=>lids.map(lid=>({lid,title:'Film '+lid,year:2001,url:'https://letterboxd.com/film/'+lid+'/'}));
const drain=async db=>{for(;;){const todo=await Watchlist.pendingEffects(db);assert.equal(todo.ok,true);if(!todo.effects.length)return;const e=todo.effects[0];const out=await Watchlist.completeEffect(db,{snapshotId:e.snapshotId,effect:e.effect,receipt:'r:'+e.version+':'+e.effect},{now:NOW});assert.equal(out.ok,true,JSON.stringify(out));}};
const marker=file=>rows(file,'SELECT mode,generation,writes FROM watchlist_authority')[0];
const pointer=file=>rows(file,'SELECT version,snapshot_id,revision FROM watchlist_current WHERE id=1')[0];
const version=file=>Number(rows(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'personal%' OR name LIKE 'watchlist_listing%'")[0].n);
// A populated predecessor: Watchlist authority d1/open at generation 1 with retained snapshots/changes/ledger. `held` places a hold from another operation (generation bumped).
async function drained({held=false}={}){
 const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base72,file);
 sqlite(file,OPEN_FILM_PERSON+"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;");
 const db=d1Standin(file);
 for(const [lids,id,minute] of [[['lbA','lbB'],'p1',1],[['lbA','lbB','lbC'],'p2',2],[['lbA','lbC'],'p3',3]]){assert.equal((await Watchlist.publishSnapshot(db,filmsOf(lids),{scanId:id,observedAt:at(minute),runId:'run-'+id,slotKey:'20261209-1030'},{now:NOW})).ok,true);await drain(db);}
 if(held)sqlite(file,"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;");
 return {file,db};
}
// The bytes of the proposed numbered file. When the owner-numbered file is in the repository (the admitted tree, carriers retired) they come from it and must equal the pins; before
// admission they are GENERATED from the staged carriers. Either way the tests below run against ISOLATED scratch trees: an ADMITTED one (the numbered file at the pinned path and the
// complete executable closure) and an UNADMITTED one (the same without the numbered file); the repository tree itself is never used as either.
const admittedName=Op.G1_ITEM.file.split('/').pop();
const repoAdmitted=fs.existsSync('migrations/'+admittedName)?fs.readFileSync('migrations/'+admittedName):null;
const carriersPresent=G1_CARRIERS.every(item=>fs.existsSync(item.file));
assert.ok(repoAdmitted||carriersPresent,'neither the admitted numbered file nor the staged carriers exist');
const candidateBytes=repoAdmitted||buildG1Candidate({number:Op.G1_NUMBER}).bytes;
const candidate={bytes:candidateBytes,text:candidateBytes.toString('utf8'),sha256:createHash('sha256').update(candidateBytes).digest('hex'),blob:createHash('sha1').update('blob '+candidateBytes.length+'\0').update(candidateBytes).digest('hex')};
const closureFiles=()=>Op.dependencyPins('.').map(line=>line.split(' ')[0]);
function scratchTree(name,{admitted=true,mutate=null}={}){
 const dir=path.join(root,name);
 fs.mkdirSync(path.join(dir,'migrations'),{recursive:true});
 for(const file of [Op.G1_REFERENCE_FILE,...closureFiles()]){fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});fs.copyFileSync(file,path.join(dir,file));}
 if(admitted)fs.writeFileSync(path.join(dir,Op.G1_ITEM.file),mutate?mutate(candidate.bytes):candidate.bytes);
 return dir;
}
const ADM=scratchTree('adm');
const UNADM=scratchTree('unadm',{admitted:false});
const params=(made,over={})=>({through:73,start:72,pointerVersion:pointer(made.file).version,watchlistGeneration:marker(made.file).generation,manifestSha256:Op.manifestSha256(ADM),operatorSha256:Op.operatorSha256(),...over});
const ctxOf=()=>{const ctx={writeState:'none',applied:[],bookmarks:{},track(state){ctx.writeState=state;},readBookmark:async()=>({bookmark:'m'})};return ctx;};
const asStatement=binding=>({...binding,prepare:text=>binding.prepare(text),async batch(statements){try{return await binding.batch(statements);}catch(error){throw new D1Error('statement',String(error.message||error));}}});
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,600));return error;}assert.fail('expected '+reason);};
const run=(made,p,{binding=made.db,ctx=ctxOf(),clock=clockAt(NOW),tree=ADM}={})=>Op.execute('apply',{binding,ctx,params:p,clock,root:tree});
const image=file=>rows(file,'SELECT type,name,sql FROM sqlite_master ORDER BY name');

// ===== 1. pins: manifest, reference, admitted bytes, dependencies, operator separation =====
{
 assert.equal(Op.G1_NUMBER,73);assert.equal(Op.G1_BASE,72);
 assert.equal(candidate.sha256,Op.G1_ITEM.sha256);assert.equal(candidate.blob,Op.G1_ITEM.blob);
 assert.equal(serialize(buildV72Reference()),fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 const ref=Op.loadReference('.');
 assert.equal(ref.at.get(72).size,724,'724 definitions at the predecessor (the 0072 apply readback of 09.12 was 724/724)');
 assert.equal(ref.at.get(73).size,724+64,'the candidate adds exactly its 64 named objects');
 assert.equal(Op.g1Objects('.').length,64);
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 assert.equal(Op.manifestSha256(UNADM),Op.manifestSha256(ADM),'admitted and unadmitted scratch trees carry the same pinned reference and executable closure');
 assert.equal(Op.manifestSha256('.'),Op.manifestSha256(ADM),'the scratch closure equals the repository bytes');
 assert.deepEqual(Op.EXTRA_DEPENDENCIES,['src/watchlist-listing-evidence.js','src/watchlist-d1.js']);
 // the approval binds the ACTUAL executable artifact: the capability semantics, the operator itself and the transitive closure of its imports (parser/window helper, D1 adapter, production binding)
 const closure=closureFiles();
 for(const file of ['src/watchlist-listing-evidence.js','src/watchlist-d1.js','scripts/personal-g1-window-production.mjs','scripts/d1-migration-window-production.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs'])assert.ok(closure.includes(file),file+' is bound by the manifest');
 for(const line of Op.manifestText('.').split('\n').filter(l=>l.startsWith('dep ')))assert.match(line,/^dep [\w./-]+ [0-9a-f]{64}$/);
 const Shared=await import('../scripts/d1-migration-window-production.mjs');
 assert.notEqual(Shared.operatorSha256(),Op.operatorSha256());
 // the production path never uses the generator or the staged carriers
 const source=fs.readFileSync('scripts/personal-g1-window-production.mjs','utf8');
 assert.equal(/personal-g1-candidate|staged\//.test(source.replace(/^\/\/.*$/gm,'')),false,'the operator code reads only the admitted numbered file');
 assert.equal(Op.admittedFile(ADM).sha256,Op.G1_ITEM.sha256);
 assert.throws(()=>Op.admittedFile(UNADM),error=>error.reason==='not_admitted','the explicitly unadmitted tree refuses');
 assert.equal(Op.admittedFile(ADM).sha256,candidate.sha256,'admission and execution use the same bytes: the numbered file in the tree equals the pinned bytes');
 // the reference regenerates from the ADMITTED tree after the carriers are retired (the numbered file is the only source)
 const retired=path.join(root,'retired');fs.mkdirSync(path.join(retired,'migrations'),{recursive:true});
 for(const name of names.filter(n=>Number(n.slice(0,4))<=72))fs.copyFileSync('migrations/'+name,path.join(retired,'migrations',name));
 fs.writeFileSync(path.join(retired,Op.G1_ITEM.file),candidate.bytes);
 for(const f of ['scripts','src','docs'])if(fs.existsSync(f))fs.cpSync(f,path.join(retired,f),{recursive:true});
 assert.equal(serialize(buildV72Reference(retired)),fs.readFileSync(Op.G1_REFERENCE_FILE,'utf8'));
}

// ===== 2. status is read-only: before admission (the repository) and with the admitted file =====
{
 const made=await drained();
 const before=image(made.file);
 const bare=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:UNADM});
 assert.equal(bare.writes,false);assert.equal(bare.writeState,'none');assert.equal(bare.admitted,false,'the unadmitted scratch tree has no numbered file');assert.equal(bare.candidate.tentative,true);
 const report=await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM});
 assert.equal(report.admitted,true);assert.equal(report.candidate.statements,68);assert.equal(report.candidate.objects,64);
 assert.equal(report.schemaVersion,72);assert.equal(report.chain.verified,true);assert.deepEqual(report.chain.acceptedAlternates,[]);
 assert.equal(report.plan[73].decision,'apply');assert.equal(report.facts.marker.writes,'open');
 assert.deepEqual(image(made.file),before);
 const held=await drained({held:true});
 assert.equal((await Op.execute('status',{binding:held.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'authority_held');
}

// ===== 3. the exact apply: ONE atomic batch (guard, 68 admitted statements, capability), full readback, no hold =====
{
 const made=await drained();
 const markerBefore=marker(made.file),pin=pointer(made.file);
 const sent=[];const spy={prepare:text=>made.db.prepare(text),async batch(statements){sent.push(statements.length);return made.db.batch(statements);}};
 const ctx=ctxOf();
 const result=await run(made,params(made),{ctx,binding:spy});
 assert.equal(result.writeState,'committed');
 assert.deepEqual(sent,[70],'exactly one batch: 1 guard + 68 admitted statements + 1 capability');
 assert.deepEqual(result.applied.map(item=>item.step),['schema+capture']);
 assert.deepEqual(Object.keys(ctx.bookmarks),['before73']);
 assert.equal(version(made.file),73);
 assert.deepEqual(rows(made.file,'SELECT id,mode,generation,captured_through FROM watchlist_listing_capability'),[{id:1,mode:'capture',generation:0,captured_through:pin.version}]);
 assert.deepEqual(marker(made.file),markerBefore,'no hold was placed and none was lifted: the marker is untouched');
 assert.deepEqual(pointer(made.file),pin);
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n,0,'no seed');
 assert.equal(rows(made.file,'SELECT COUNT(*) AS n FROM personal_stage')[0].n,0);
 assert.equal(result.after.chain.verified,true);
 // the capability row equals what the existing fenced helper writes (same columns, mode capture, generation 0, pinned through)
 const twin=await drained();sqlite(twin.file,candidate.text);
 const helper=await (await import('../src/watchlist-listing-evidence.js')).activateListingCapture(twin.db,{expectedPointerVersion:pointer(twin.file).version,now:NOW});
 assert.equal(helper.ok,true);
 assert.deepEqual(rows(twin.file,'SELECT id,mode,generation,captured_through,updated_at FROM watchlist_listing_capability'),rows(made.file,'SELECT id,mode,generation,captured_through,updated_at FROM watchlist_listing_capability'));
 // a replay refuses; status reports completion only because the capability is valid
 const again=await run(made,params(made)).catch(error=>error);
 assert.equal(again.reason,'start_mismatch');
 assert.equal((await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'installed_unverified','without the ORIGINAL pin the target state is only structural');
 assert.equal((await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM,params:{pointerVersion:pin.version}})).plan[73].decision,'already_at_target','with the original pin the exact G1 acceptance holds');
 // a natural publisher after the apply: with the capability present it publishes and captures (nothing is held, nothing to release)
 const next=await Watchlist.publishSnapshot(made.db,filmsOf(['lbA','lbB','lbD']),{scanId:'p9',observedAt:at(9),runId:'run-p9',slotKey:'20261209-1100'},{now:NOW+600000});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.ok(pointer(made.file).version>pin.version);
 assert.equal(rows(made.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(made.file).version,'the natural publication advances the capture');
}

// ===== 4. refusals before any write: every one leaves the database byte-identical =====
{
 const changedTree=(name,file)=>{const dir=scratchTree(name);fs.appendFileSync(path.join(dir,file),'\n// changed after approval\n');return dir;};
 const mismatchedDep=changedTree('dep-changed','src/watchlist-d1.js');
 const wrongBytes=scratchTree('wrong-bytes',{mutate:bytes=>Buffer.concat([bytes,Buffer.from('-- extra\n')])});
 const cases=[
  ['not admitted (unadmitted scratch tree)',()=>drained(),made=>params(made,{manifestSha256:Op.manifestSha256(UNADM)}),'not_admitted',UNADM],
  ['wrong bytes at the admitted path',()=>drained(),made=>params(made,{manifestSha256:Op.manifestSha256(wrongBytes)}),'file_not_pinned',wrongBytes],
  ['changed dependency pin after approval',()=>drained(),made=>params(made),'manifest_sha256_mismatch',mismatchedDep],
  ...['scripts/d1-adapter.mjs','scripts/d1-migration-window-production.mjs','scripts/published-epg-production.mjs','scripts/migration-export.mjs'].map(file=>['changed executable closure file '+file,()=>drained(),made=>params(made),'manifest_sha256_mismatch',changedTree('closure-'+file.replace(/\W/g,'_'),file)]),
  ['authority held by another operation',()=>drained({held:true}),made=>params(made),'authority_held',ADM],
  ['wrong Watchlist generation pin',()=>drained(),made=>params(made,{watchlistGeneration:marker(made.file).generation-1}),'authority_moved',ADM],
  ['pointer moved (wrong pin)',()=>drained(),made=>params(made,{pointerVersion:pointer(made.file).version-1}),'pointer_moved',ADM],
  ['wrong manifest digest',()=>drained(),made=>params(made,{manifestSha256:'0'.repeat(64)}),'manifest_sha256_mismatch',ADM],
  ['wrong operator digest',()=>drained(),made=>params(made,{operatorSha256:'0'.repeat(64)}),'operator_sha256_mismatch',ADM],
  ['start mismatch',()=>drained(),made=>params(made,{start:71}),'start_mismatch',ADM],
  ['target invalid',()=>drained(),made=>params(made,{through:74}),'target_invalid',ADM],
 ];
 for(const [label,make,build,reason,tree] of cases){
  const made=await make();
  const before=image(made.file);
  const ctx=ctxOf();
  await stop(run(made,build(made),{ctx,tree}),reason);
  assert.equal(ctx.writeState,'none',label);
  assert.deepEqual(image(made.file),before,label+': nothing written');
  assert.equal(version(made.file),72,label);
 }
 const notD1=await drained();sqlite(notD1.file,"UPDATE watchlist_authority SET mode='epg',writes='open',generation=0 WHERE id=1;");
 assert.equal((await Op.execute('status',{binding:notD1.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'authority_not_d1');
 const wrong=path.join(root,'wrong71.sqlite');fs.copyFileSync(base71,wrong);
 assert.equal((await Op.execute('status',{binding:d1Standin(wrong),clock:clockAt(NOW),root:ADM})).plan[73].decision,'schema_unexpected');
 const partial=await drained();sqlite(partial.file,'CREATE TABLE personal_guard (x INTEGER);');
 const partialBefore=image(partial.file);
 await stop(run(partial,params(partial)),'partial_schema');
 assert.deepEqual(image(partial.file),partialBefore);
 const drift=await drained();sqlite(drift.file,'CREATE INDEX stray_g1_index ON film (updated_at);');
 await stop(run(drift,params(drift)),'predecessor_unverified');
}

// ===== 5. a write between the first read and the reread stops the apply; a stale clock refuses =====
{
 const made=await drained();
 const ctx=ctxOf();
 ctx.readBookmark=async()=>{sqlite(made.file,"UPDATE watchlist_current SET revision=revision+1 WHERE id=1;");return {bookmark:'m'};};
 const error=await stop(run(made,params(made),{ctx}),'intervening_write');
 assert.equal(ctx.writeState,'none');assert.equal(version(made.file),72);assert.ok(error.details.state);
 const slow=await drained();let jumped=false;
 await stop(run(slow,params(slow),{clock:()=>NOW+(jumped?61000:0),ctx:Object.assign(ctxOf(),{readBookmark:async()=>{jumped=true;return {bookmark:'m'};}})}),'preflight_stale');
 assert.equal(version(slow.file),72);
}

// ===== 6. interleavings IMMEDIATELY BEFORE the batch on the real schema: the guard inside the batch aborts it whole =====
{
 const cases=[
  ['another operation places a hold',file=>"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;"],
  ['the generation is bumped (hold and release by someone else)',file=>"UPDATE watchlist_authority SET generation=generation+1 WHERE id=1;"],
  ['the authority leaves d1',file=>"UPDATE watchlist_authority SET mode='epg',writes='held',generation=generation+1 WHERE id=1;"],
  ['an old-code publication moves the pointer',file=>"UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='moved-by-old-writer' WHERE id=1;"],
 ];
 for(const [label,change] of cases){
  const made=await drained();
  const wrapped=asStatement({prepare:text=>made.db.prepare(text),async batch(statements){sqlite(made.file,change(made.file));return made.db.batch(statements);}});
  const ctx=ctxOf();
  const error=await stop(run(made,params(made),{binding:wrapped,ctx}),'statement_failed');
  assert.equal(error.details.fileOutcome,'not_applied',label);assert.ok(error.details.drift.length>0,label+': the other actor\'s change is reported as drift');
  assert.equal(version(made.file),72,label);assert.equal(objects(made.file),0,label+': the whole batch rolled back');
 }
}

// ===== 6b. the REAL publisher against G1 (ADR 0246 7.1 step 2: the fence of the deployed compatible publisher, no hold) =====
{
 // (a) a publication PLANNED while the capability is absent: G1 lands before its promotion batch commits, so the publisher's own LISTING_ABSENT_GUARD aborts the promotion whole
 const made=await drained();
 const pin=pointer(made.file);
 let applied=null;
 const racing=d1Standin(made.file,{onBatch:async statements=>{
  if(applied||!statements.some(item=>/INSERT INTO watchlist_snapshot\b/.test(item.text)))return;
  applied=await run(made,params(made));
 }});
 const planned=await Watchlist.publishSnapshot(racing,filmsOf(['lbA','lbB','lbF']),{scanId:'p20',observedAt:at(20),runId:'run-p20',slotKey:'20261209-1110'},{now:NOW+1200000});
 assert.ok(applied&&applied.writeState==='committed','G1 won the race');
 assert.equal(planned.ok,false,'the planned publication aborted whole: '+JSON.stringify(planned));
 assert.deepEqual(pointer(made.file),pin,'the pointer did not move: nothing of the planned publication committed');
 assert.equal(rows(made.file,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE scan_id='p20'")[0].n,0);
 assert.equal(version(made.file),73);
 // the next compatible publication (planned against the installed capability) captures
 const next=await Watchlist.publishSnapshot(made.db,filmsOf(['lbA','lbB','lbF']),{scanId:'p21',observedAt:at(21),runId:'run-p21',slotKey:'20261209-1115'},{now:NOW+1300000});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.equal(rows(made.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(made.file).version);
 // (b) the promotion commits FIRST: the pointer moves and the G1 batch refuses whole with the other writer's move reported as drift; a fresh run from a fresh pin then succeeds
 const second=await drained();
 const stale=params(second);
 const wrapped=asStatement({prepare:text=>second.db.prepare(text),async batch(statements){
  const won=await Watchlist.publishSnapshot(second.db,filmsOf(['lbA','lbB','lbG']),{scanId:'p22',observedAt:at(22),runId:'run-p22',slotKey:'20261209-1120'},{now:NOW+1400000});
  assert.equal(won.ok,true,JSON.stringify(won));
  return second.db.batch(statements);
 }});
 const refusal=await stop(run(second,stale,{binding:wrapped}),'statement_failed');
 assert.equal(refusal.details.fileOutcome,'not_applied');assert.ok(refusal.details.drift.includes('pointer'));
 assert.equal(version(second.file),72);assert.equal(objects(second.file),0);
 const fresh=await run(second,params(second));
 assert.equal(fresh.writeState,'committed');
 const after=await Watchlist.publishSnapshot(second.db,filmsOf(['lbA','lbB','lbG','lbH']),{scanId:'p23',observedAt:at(23),runId:'run-p23',slotKey:'20261209-1125'},{now:NOW+1500000});
 assert.equal(after.ok,true,JSON.stringify(after));
 assert.equal(rows(second.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(second.file).version);
 // (c) a KNOWN incompatible (pre-I7) publication after G1 is not silently accepted: it leaves a gap the next compatible publication refuses until AIR-901 catch-up
 const gap=await drained();await run(gap,params(gap));
 const prefix=rows(gap.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through;
 sqlite(gap.file,"UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='old-code' WHERE id=1;");
 const refused=await Watchlist.publishSnapshot(gap.db,filmsOf(['lbA','lbB','lbZ']),{scanId:'p24',observedAt:at(24),runId:'run-p24',slotKey:'20261209-1130'},{now:NOW+1600000});
 assert.equal(refused.ok,false,'the gap refuses; catch-up (AIR-901) is the only way forward');
 assert.equal(rows(gap.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,prefix,'the prefix did not advance past the missed predecessor');
 // reconciliation judges that legitimate lag against the ORIGINAL pin
 const lag=await Op.execute('status',{binding:gap.db,clock:clockAt(NOW),root:ADM,params:{pointerVersion:prefix}});
 assert.equal(lag.plan[73].decision,'already_at_target');
}

// ===== 7. uncertainty: lost reply before/after commit, unreadable readback, readback mismatch; schema without capture is reported, never adopted; nothing is retried =====
{
 // lost before commit: nothing reached the database, the operator still cannot know
 const lostBefore=await drained();
 let sends=0;
 const dropBefore={prepare:text=>lostBefore.db.prepare(text),async batch(){sends++;throw new D1Error('write_uncertain','connection reset');}};
 const ctxA=ctxOf();
 const errA=await stop(run(lostBefore,params(lostBefore),{binding:dropBefore,ctx:ctxA}),'write_uncertain');
 assert.equal(errA.details.fileOutcome,'unknown');assert.equal(ctxA.writeState,'unknown');assert.equal(sends,1,'no blind retry');
 assert.equal(version(lostBefore.file),72,'the readback shows the predecessor untouched; recovery is a fresh read and a fresh exact GO, never a replay');
 // lost after commit: the batch landed, the reply was lost
 const lostAfter=await drained();
 let sendsAfter=0;
 const dropAfter={prepare:text=>lostAfter.db.prepare(text),async batch(statements){sendsAfter++;await lostAfter.db.batch(statements);throw new D1Error('write_uncertain','reply lost');}};
 const ctxB=ctxOf();
 await stop(run(lostAfter,params(lostAfter),{binding:dropAfter,ctx:ctxB}),'write_uncertain');
 assert.equal(ctxB.writeState,'unknown');assert.equal(sendsAfter,1);
 assert.equal(version(lostAfter.file),73);
 assert.equal(rows(lostAfter.file,'SELECT mode,captured_through FROM watchlist_listing_capability')[0].mode,'capture','atomic: the capability committed with the schema');
 const afterStatus=await Op.execute('status',{binding:lostAfter.db,clock:clockAt(NOW),root:ADM,params:{pointerVersion:pointer(lostAfter.file).version}});
 assert.equal(afterStatus.plan[73].decision,'already_at_target','a read-only reconcile with the original pin proves completion from the valid capability');
 assert.equal((await Op.execute('status',{binding:lostAfter.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'installed_unverified','without the pin the status cannot claim acceptance');
 // unavailable readback after the batch
 const unreadable=await drained();
 let flip=false;
 const blind={prepare:text=>flip?{bind:()=>({all:async()=>{throw new Error('read unavailable');},first:async()=>{throw new Error('read unavailable');}})}:unreadable.db.prepare(text),async batch(statements){await unreadable.db.batch(statements);flip=true;}};
 const ctxC=ctxOf();
 const errC=await stop(run(unreadable,params(unreadable),{binding:blind,ctx:ctxC}),'write_uncertain');
 assert.equal(errC.details.reason,'readback_unreadable');assert.equal(ctxC.writeState,'unknown');
 // readback mismatch (the capability moved by another writer right after the commit)
 const mismatch=await drained();
 const tamper={prepare:text=>mismatch.db.prepare(text),async batch(statements){await mismatch.db.batch(statements);sqlite(mismatch.file,'UPDATE watchlist_listing_capability SET captured_through=captured_through+1 WHERE id=1;');}};
 const errD=await stop(run(mismatch,params(mismatch),{binding:tamper,ctx:ctxOf()}),'write_uncertain');
 assert.equal(errD.details.reason,'readback_mismatch');assert.ok(errD.details.problems.includes('capability:capability_invalid:prefix_ahead_of_pointer'),JSON.stringify(errD.details.problems));
 // schema without capture (out of protocol; never produced by the atomic batch): reported, refused, no repair path
 const schemaOnly=await drained();sqlite(schemaOnly.file,candidate.text);
 assert.equal((await Op.execute('status',{binding:schemaOnly.db,clock:clockAt(NOW),root:ADM})).plan[73].decision,'schema_without_capture');
 const before=image(schemaOnly.file);
 await stop(run(schemaOnly,params(schemaOnly,{start:73})),'schema_without_capture');
 assert.deepEqual(image(schemaOnly.file),before);
}

// ===== 7b. natural activity between the commit and the readback is NOT a failure (nothing is drained) =====
{
 const made=await drained();
 const pin=pointer(made.file);
 const natural={prepare:text=>made.db.prepare(text),async batch(statements){await made.db.batch(statements);
  const next=await Watchlist.publishSnapshot(made.db,filmsOf(['lbA','lbB','lbE']),{scanId:'p10',observedAt:at(10),runId:'run-p10',slotKey:'20261209-1105'},{now:NOW+600000});
  assert.equal(next.ok,true,JSON.stringify(next));}};
 const result=await run(made,params(made),{binding:natural});
 assert.equal(result.writeState,'committed');
 assert.ok(pointer(made.file).version>pin.version);
 assert.ok(rows(made.file,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence')[0].n>0,'the natural new-code publication wrote evidence');
 assert.equal(rows(made.file,'SELECT captured_through FROM watchlist_listing_capability')[0].captured_through,pointer(made.file).version);
 // a hold placed by someone else right after the commit is NOT absorbed: the marker comparison reports it
 const held=await drained();
 const hold={prepare:text=>held.db.prepare(text),async batch(statements){await held.db.batch(statements);sqlite(held.file,"UPDATE watchlist_authority SET writes='held',generation=generation+1 WHERE id=1;");}};
 const err=await stop(run(held,params(held),{binding:hold}),'write_uncertain');
 assert.ok(err.details.problems.includes('marker'));
}

// ===== 7c. fail-closed reconciliation: the capability judged against the pointer (one observation) and the ORIGINAL pin =====
{
 const applied=async()=>{const made=await drained();await run(made,params(made));return made;};
 const decision=async(made,pin)=>(await Op.execute('status',{binding:made.db,clock:clockAt(NOW),root:ADM,...(pin===undefined?{}:{params:{pointerVersion:pin}})})).plan[73];
 const base=await applied();const V=pointer(base.file).version;
 assert.equal((await decision(base,V)).decision,'already_at_target');
 // a no-change revision update is not a publication: the strict checks still hold and acceptance is unchanged
 sqlite(base.file,'UPDATE watchlist_current SET revision=revision+1 WHERE id=1;');
 assert.equal((await decision(base,V)).decision,'already_at_target');
 const revisionOnly=await drained();
 const bump={prepare:text=>revisionOnly.db.prepare(text),async batch(statements){await revisionOnly.db.batch(statements);sqlite(revisionOnly.file,'UPDATE watchlist_current SET revision=revision+1 WHERE id=1;');}};
 assert.equal((await run(revisionOnly,params(revisionOnly),{binding:bump})).writeState,'committed','a revision-only change between commit and readback is not a failure and keeps the strict checks');
 // the original pin is required for acceptance; a pin the prefix has not reached, or one ahead of the pointer, fails closed
 assert.equal((await decision(base)).decision,'installed_unverified');
 assert.equal((await decision(base,V+1)).decision,'capability_invalid');assert.equal((await decision(base,V+1)).detail,'prefix_before_pin');
 // impossible states on the real schema, each reported and never accepted (the schema constraints do not enforce the cross-table invariant, so they can be written out of band)
 const cases=[
  ['prefix ahead of the pointer',"UPDATE watchlist_listing_capability SET captured_through=captured_through+5",'prefix_ahead_of_pointer'],
  ['capture row with a non-zero generation',"UPDATE watchlist_listing_capability SET generation=1",'capture_generation'],
 ];
 for(const [label,change,detail] of cases){
  const made=await applied();const pin=pointer(made.file).version;
  const bad=raw(made.file,change);
  if(bad.status!==0){assert.match(bad.stderr,/constraint|trigger|regress|ABORT|CHECK/i,label+': the schema itself refuses this write');continue;}
  const verdict=await decision(made,pin);
  assert.notEqual(verdict.decision,'already_at_target',label);
  assert.equal(verdict.detail,detail,label);
  await stop(run(made,params(made,{start:73})),verdict.decision);
 }
 // sealed states are distinguished from G1 completion
 assert.equal(Op.capabilityVerdict({capabilityRows:1,capability:{mode:'sealed',generation:1,capturedThrough:4,pointerVersion:4}},{pin:4}).verdict,'sealed_after_g1');
 assert.equal(Op.capabilityVerdict({capabilityRows:1,capability:{mode:'sealed',generation:0,capturedThrough:4,pointerVersion:4}},{pin:4}).verdict,'capability_invalid');
 assert.equal(Op.capabilityVerdict({capabilityRows:1,capability:{mode:'sealed',generation:2,capturedThrough:3,pointerVersion:4}},{pin:3}).verdict,'capability_invalid','a sealed prefix behind the pointer is impossible');
 for(const bad of [{mode:'x',generation:0,capturedThrough:1,pointerVersion:1},{mode:'capture',generation:0,capturedThrough:2,pointerVersion:1},{mode:'capture',generation:0,capturedThrough:'3',pointerVersion:3},{mode:'capture',generation:-1,capturedThrough:1,pointerVersion:1},null])assert.notEqual(Op.capabilityVerdict({capabilityRows:1,capability:bad},{pin:1}).verdict,'already_at_target');
 assert.equal(Op.capabilityVerdict({capabilityRows:0,capability:null},{pin:1}).verdict,'schema_without_capture');
 assert.equal(Op.capabilityVerdict({capabilityRows:2,capability:null},{pin:1}).verdict,'capability_invalid');
 // the status CLI accepts the original pin and nothing else
 assert.deepEqual(Op.parseArgs(['node','op','--target','iptv','--status','--pointer-version','3']).params,{pointerVersion:3});
 assert.throws(()=>Op.parseArgs(['node','op','--target','iptv','--status','--pointer-version','x']),error=>error.reason==='usage');
}

// ===== 8. the CLI: usage, target, confirm and the full runner with injected dependencies =====
{
 const A=(...args)=>['node','op',...args];
 const good=['--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version','3','--watchlist-generation','2','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)];
 assert.equal(Op.parseArgs(A(...good)).command,'apply');
 for(const bad of [
  ['--target','iptv','--apply'],
  ['--target','other','--status'],
  ['--target','iptv','--apply','--confirm','apply','--start','72','--through','74','--pointer-version','3','--watchlist-generation','2','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)],
  ['--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--manifest-sha256','a'.repeat(64),'--operator-sha256','b'.repeat(64)],
  ['--window','v72','--target','iptv','--status'],
 ])assert.throws(()=>Op.parseArgs(A(...bad)),/usage|target|confirm/);
 assert.deepEqual(Op.parseArgs(A('--status')).report,{configured:false,writes:false,writeState:'none'});
 const argvOf=made=>A('--target','iptv','--apply','--confirm','apply','--start','72','--through','73','--pointer-version',String(pointer(made.file).version),'--watchlist-generation',String(marker(made.file).generation),'--manifest-sha256',Op.manifestSha256(ADM),'--operator-sha256',Op.operatorSha256());
 const made=await drained();
 const out=await Op.runPersonalG1Window({argv:argvOf(made),deps:{binding:made.db,bookmark:async()=>({bookmark:'m'})},clock:clockAt(NOW),root:ADM});
 assert.equal(out.exit,0);assert.equal(out.result.writeState,'committed');assert.equal(version(made.file),73);assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter);
 assert.equal('holdPreserved' in out.result,false);
 const bare=await drained();
 const notAdmitted=await Op.runPersonalG1Window({argv:argvOf(bare),deps:{binding:bare.db},clock:clockAt(NOW),root:UNADM});
 assert.equal(notAdmitted.exit,3);assert.equal(notAdmitted.result.reason,'not_admitted');
 assert.equal(notAdmitted.result.writeState,'none');assert.equal(version(bare.file),72);
 const held=await drained({held:true});
 const stopped=await Op.runPersonalG1Window({argv:argvOf(held),deps:{binding:held.db},clock:clockAt(NOW),root:ADM});
 assert.equal(stopped.exit,3);assert.equal(stopped.result.reason,'authority_held');assert.equal(stopped.result.writeState,'none');assert.equal(stopped.result.writes,false);
}
console.log('personal g1 window: ok');
