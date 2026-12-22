import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-962 (ADR 0244 D8b-pre): the offline full-credits parity census (scripts/catalog-credits-census.mjs). Real migrated schema (sqlite3 CLI), synthetic ids only, a LOCAL replica only.
// Nothing here reads production, calls a provider or writes anything but scratch databases in the OS temp directory.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as C from '../scripts/catalog-credits-census.mjs';
import {CHUNK_SIZE,chunkCredits,expectedDigest,canonicalJson,Plan} from '../src/catalog-enrichment-plan.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-credits-census-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const run=(file,text,json=false)=>{const r=spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+(json?';':''),encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return json&&o?JSON.parse(o):o;};
const T='2026-12-16T10:00:00.000Z',FUTURE='2099-01-01T00:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const closed=path.join(root,'closed.sqlite'),template=path.join(root,'template.sqlite');
run(closed,chain);                                    // authority still R2: the census must STOP
fs.copyFileSync(closed,template);
for(const text of ["UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])run(template,text);
assert.deepEqual(run(template,'SELECT mode,cutover FROM film_person_authority',true),[{mode:'d1',cutover:'open'}]);

// ---- a world builder: films, persons, stored credits, trusted anchors and the state rows the producer writes ----
let worlds=0;
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const fid=n=>'film:f'+String(n).padStart(4,'0'),pid=(role,key)=>'person:'+role+'/'+key;
const World=()=>{
 const file=path.join(root,'w'+(worlds++)+'.sqlite');fs.copyFileSync(template,file);
 const sql=[];
 const persons=new Set(),films=new Set(),extRows=new Map(),digestFilms=new Map();
 const w={file,sql,
  film(id,{updatedAt=T,revision=1}={}){if(!films.has(id)){films.add(id);sql.push(`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(updatedAt)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},${revision},${q(updatedAt)});`);}return w;},
  person(id){if(!persons.has(id)){persons.add(id);sql.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(T)});`);}return w;},
  credit(film,person,role,ordinal){w.film(film).person(person);sql.push(`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(film)},${q(person)},${q(role)},${ordinal});`);return w;},
  ext(film,scheme,value,trusted=1,conflicting=0){w.film(film);(extRows.get(film)||extRows.set(film,[]).get(film)).push({scheme,value,trusted,conflicting});sql.push(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film)},${q(scheme)},${q(value)},${trusted},${conflicting});`);return w;},
  // the Film row as the producer keeps it: status, the pending anchor-check marker, and film_json with the recorded anchors and applicable sources
  filmRow(film,{status='active',reason=null,epoch=3,applicable=['letterboxd'],anchors={letterboxd:'A'+Number(film.slice(6)),tmdb:null},json=true,planExt=null}={}){w.film(film);digestFilms.set(film,planExt);sql.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch,film_json) VALUES (${q(film)},'film','*',0,${q(status)},${q(reason)},${q(T)},${q(T)},${epoch},${q(json?JSON.stringify({applicable,anchors,anchorDigest:'@@D:'+film+'@@'}):null)});`);return w;},
  slot(film,{source='letterboxd',slot=0,status='complete',reason=null,version='v1',epoch=1,anchor='A'+Number(film.slice(6)),expected=null,gaps=null,rawGaps=null}){w.film(film);sql.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,anchor,due_since,updated_at,refresh_epoch,source_version,expected_json,gaps_json) VALUES (${q(film)},'credits',${q(source)},${slot},${q(status)},${q(reason)},${q(anchor)},${q(T)},${q(T)},${epoch},${q(version)},${q(expected&&(typeof expected==='string'?expected:JSON.stringify(expected)))},${q(rawGaps??(gaps&&JSON.stringify(gaps)))});`);return w;},
  // the whole expected set as the producer persists it: chunks of CHUNK_SIZE, one digest, one total
  async plan(film,pairs,{source='letterboxd',status='complete',statuses=null,gaps=null,rawGaps=null,version='v1',anchor,epochs=null,skip=[]}={}){
   const items=pairs.map(([personId,role])=>({personId,role}));const chunks=chunkCredits(items),digest=await expectedDigest(items);
   for(const chunk of chunks){if(skip.includes(chunk.slot))continue;const extra=anchor===undefined?{}:{anchor};w.slot(film,{source,slot:chunk.slot,status:statuses?statuses[chunk.slot]:status,version,epoch:epochs?epochs[chunk.slot]:1,expected:{digest,total:chunks.length,items:chunk.items.map(item=>[item.personId,item.role])},gaps,rawGaps,...extra});}
   return w;},
  // a Film in the shape the producer leaves it after a settled planning: Film row, one trusted anchor, a complete plan, the stored credits
  async current(n,{source='letterboxd',pairs=null,rowOpts={},ext='default',stored=true,...planOpts}={}){
   const film=fid(n),anchor='A'+n,namespace=source==='tmdb'?'tmdb_actor':'actor';
   const list=pairs||[[pid(namespace,'p'+n),'actor']];
   if(rowOpts!==false)w.filmRow(film,{applicable:source==='tmdb'?['tmdb','wikidata']:['letterboxd'],anchors:source==='tmdb'?{letterboxd:null,tmdb:anchor}:{letterboxd:anchor,tmdb:null},...rowOpts});else w.film(film);
   if(ext==='default')w.ext(film,source,anchor);else for(const [scheme,value] of ext)w.ext(film,scheme,value);
   await w.plan(film,list,{source,...planOpts});
   if(stored)list.forEach(([person,role],index)=>w.credit(film,person,role,index));
   return w;},
  // the anchor digest a Film row records is the one the producer computed at planning: the clean (trusted, non-conflicting) rows, no other owner, no retirement
  exec(){let text=sql.join('\n');for(const [film,planned] of digestFilms){const rows=(planned?planned.map(([scheme,value])=>({scheme,value,trusted:1,conflicting:0})):extRows.get(film)||[]).filter(row=>row.trusted===1).map(row=>({...row,otherOwner:false,retired:false}));text=text.split('@@D:'+film+'@@').join(crypto.createHash('sha256').update(canonicalJson({anchors:Plan.computeAnchors(rows).digestRows})).digest('hex'));}run(file,text);sql.length=0;digestFilms.clear();return w;},
  retire(film,movieId){sql.push(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('req-${film}-${movieId}',${q(film)},'retire','L${movieId}',${q(movieId)},'9${movieId}','{}','{"by":"owner","at":"${T}","source":"test"}','owner_request','{}','${T}');`);return w;},
  reader(){return C.sqliteReplicaReader(file);}
 };
 return w;
};
const census=(world,options={})=>C.runCensus({read:world.reader(),now:()=>T,snapshotLevel:'immutable_replica',...options});   // a local replica nobody changes is the one reader that earns `consistent`
const stops=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.stack).slice(0,300));return error;}assert.fail('expected '+reason);};
// a reader that lets a test act on the database right after the n-th answer of a statement kind (the way a concurrent writer would)
const watching=(world,hooks)=>{const inner=world.reader(),seen={};return (sql,params)=>{const rows=inner(sql,params);const kind=Object.keys(C.READ_STATEMENTS).find(name=>C.READ_STATEMENTS[name]===sql);seen[kind]=(seen[kind]||0)+1;const out=hooks[kind]?hooks[kind](rows,seen[kind],params):rows;return out===undefined?rows:out;};};

// ======== 1. the full supported set: not a UI cap, not "one slot complete" ========
{
 const w=World();
 // F1: exact parity, one person as BOTH director and actor (two distinct pairs), more actors than any display cap
 const a=[];for(let i=0;i<12;i++)a.push([pid('actor','a'+i),'actor']);a.push([pid('director','d1'),'director'],[pid('actor','d1'),'actor']);
 await w.current(1,{pairs:a});
 // F2: 120 expected pairs = 3 slots (50,50,20), all stored; one superseded old slot (slot 3) of an earlier plan, excluded and counted
 const big=[];for(let i=0;i<120;i++)big.push([pid('actor','b'+i),'actor']);
 await w.current(2,{pairs:big});w.slot(fid(2),{slot:3,status:'not_applicable',reason:'superseded_plan'});
 // F3: two expected missing from stored; F4: extra stored pairs (same and other namespace)
 await w.current(3,{pairs:[[pid('actor','m1'),'actor'],[pid('actor','m2'),'actor'],[pid('director','m3'),'director']],stored:false});w.credit(fid(3),pid('actor','m1'),'actor',0);
 await w.current(4,{pairs:[[pid('actor','e1'),'actor']]});
 w.credit(fid(4),pid('actor','e2'),'actor',1).credit(fid(4),pid('tmdb_actor','e3'),'actor',2);
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 assert.equal(report.accounting.filmsRead,4);assert.equal(report.accounting.classified,4);
 // F4 stores a TMDB-namespace extra beside its letterboxd plan: ADR 0269 Decision 4 keeps the published source, so it is `plan_current` with extraOtherNamespace
 assert.equal(report.classes.plan_current,4);assert.equal(report.classes['plan_unproven:credit_source_not_rederivable']||0,0);
 const merged={};for(const key of ['plan_current/letterboxd','plan_unproven/letterboxd'])for(const [name,value] of Object.entries(report.pairs[key]||{})){if(typeof value==='number')merged[name]=(merged[name]||0)+value;else{merged[name]??={director:0,actor:0};for(const role of Object.keys(value))merged[name][role]+=value[role];}}
 const p=merged;
 assert.equal(p.films,4);assert.equal(p.expected,14+120+3+1);assert.equal(p.missing,2);assert.equal(p.extra,2);
 assert.deepEqual(p.missingByRole,{director:1,actor:1});
 assert.equal(p.extraSameNamespace,1);assert.equal(p.extraOtherNamespace,1);
 assert.equal(p.filmsExact,2);assert.equal(p.filmsWithMissing,1);assert.equal(p.filmsWithExtra,1);
 assert.deepEqual(report.planIdentity.totalSlotsHistogram,{1:3,3:1});
 assert.equal(report.planIdentity.supersededSlotsExcluded,1);assert.equal(report.planIdentity.digestVerified,4);
 assert.ok(CHUNK_SIZE===50);
}

// ======== 2. a complete digest is not a current plan: the REAL lifecycle shapes (P1.1) ========
{
 const w=World();
 await w.current(1);                                                                           // settled: Film row, one trusted anchor, complete plan, version, recorded anchors
 await w.current(2,{rowOpts:false});                                                           // no Film row at all
 await w.current(3,{rowOpts:{reason:'check_anchors'}});                                        // marker kept until the rows are re-planned
 // an anchor CORRECTION as the producer leaves it before re-planning (:155-209): Film row marked, plan epoch bumped, every part row reopened `due` with its expected set CLEARED
 w.filmRow(fid(4),{reason:'check_anchors',epoch:4}).ext(fid(4),'letterboxd','A4-new').slot(fid(4),{slot:0,status:'due',epoch:2,expected:null}).credit(fid(4),pid('actor','p4'),'actor',0);
 await w.current(5,{version:null});                                                            // all source_version NULL
 await w.current(6,{epochs:[1,7],pairs:Array.from({length:60},(_,i)=>[pid('actor','z'+i),'actor'])});   // mixed per-slot refresh epochs are independent: still current
 await w.current(7,{ext:[['letterboxd','A7-other']]});                                         // the trusted external id changed after planning
 await w.current(8,{ext:[]});                                                                  // the anchor was removed
 await w.current(9,{ext:[['letterboxd','A9'],['letterboxd','A9-two']]});                       // two trusted rows of the scheme: ambiguous
 await w.current(10,{rowOpts:{applicable:['tmdb','wikidata'],anchors:{letterboxd:null,tmdb:'T'}}});   // the Film row no longer lists the plan's source
 await w.current(11,{rowOpts:{anchors:{letterboxd:'someone-else',tmdb:null}}});                // recorded anchor differs from the plan's
 await w.current(12,{rowOpts:{json:false}});                                                   // Film row without recorded facts
 await w.current(13,{anchor:null});                                                            // the plan slots record no anchor
 await w.current(14,{statuses:['complete','due'],pairs:Array.from({length:60},(_,i)=>[pid('actor','y'+i),'actor'])});   // coherent plan, work pending: resumable
 await w.current(15,{source:'tmdb'});                                                          // a tmdb plan, settled
 await w.current(16);w.slot(fid(16),{source:'tmdb',status:'not_applicable',reason:'other_credit_source'});   // the other source settled as typed: still current
 await w.current(17);w.slot(fid(17),{source:'tmdb',status:'due',expected:null});                // a pending sibling: unproven
 await w.current(18);w.slot(fid(18),{source:'tmdb',status:'complete_with_gaps',reason:'credits_other_namespace',expected:null,gaps:['credits_other_namespace']});   // a typed gap beside a plan: contradictory
 await w.current(19);w.slot(fid(19),{slot:1,status:'due',expected:null});                       // a row of the SAME source with no expected set beside the plan
 await w.current(20,{source:'tmdb'});w.slot(fid(20),{source:'letterboxd',status:'complete',expected:null});   // another source marked complete with no plan: contradictory
 w.film(fid(21)).slot(fid(21),{source:'wikidata',status:'complete',expected:{digest:'d',total:1,items:[[pid('actor','w'),'actor']]}});   // wikidata is not a credit source
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 const k=report.classes;
 assert.equal(report.accounting.classified,21);
 assert.equal(k.plan_current,4,'F1, F6 (mixed epochs), F15 (tmdb) and F16 (typed sibling) are current');
 assert.equal(k['plan_unproven:film_row_absent'],1);assert.equal(k['plan_unproven:anchor_check_pending'],1);assert.equal(k['plan_unproven:source_version_absent'],1);
 assert.equal(k['pending_no_expected:due'],1,'the corrected-anchor Film is pending, not a plan');
 assert.equal(k['plan_stale:anchor_changed'],1);assert.equal(k['plan_stale:anchor_removed'],1);assert.equal(k['plan_stale:source_not_applicable_now'],1);
 assert.equal(k['plan_stale:anchor_not_held'],1,'two trusted rows of the scheme: no anchor holds');assert.equal(k['plan_unproven:anchor_record_differs'],1);assert.equal(k['plan_unproven:anchor_facts_not_recorded'],1);assert.equal(k['plan_unproven:plan_anchor_not_recorded'],1);
 assert.equal(k['plan_resumable:slot_pending'],1);assert.equal(k['plan_unproven:sibling_pending'],1);
 assert.equal(k['plan_incomplete:contradictory_rows'],2);assert.equal(k['plan_incomplete:live_row_without_expected_set'],1);assert.equal(k['plan_incomplete:source_not_credit_source'],1);
 assert.equal(report.planIdentity.refreshEpochMixed,1,'mixed epochs are counted, never downgraded');
 assert.equal(report.pairs['plan_current/tmdb'].films,1);
 // every coherent plan is still compared; only the class says how far it can be trusted
 assert.ok(report.pairs['plan_unproven/letterboxd'].films>=7&&report.pairs['plan_stale/letterboxd'].films===4&&report.pairs['plan_resumable/letterboxd'].films===1);
}

// ======== 2b. anchor validity and source choice are re-derived with the producer's own pure functions (P1.1a) ========
{
 const w=World();
 await w.current(1);                                                                           // F1: control, current
 // F2: the plan's TMDB anchor is under a standing owner retirement
 await w.current(2,{source:'tmdb',ext:[['tmdb','606']],rowOpts:{anchors:{letterboxd:null,tmdb:'606'}},anchor:'606'});w.retire(fid(2),'606');
 // F3: another Film holds the same trusted claim
 await w.current(3);w.ext(fid(99),'letterboxd','A3',1,1);
 // F4: a retirement that a later restore superseded no longer stands -> still current
 await w.current(4,{source:'tmdb',ext:[['tmdb','707']],rowOpts:{anchors:{letterboxd:null,tmdb:'707'}},anchor:'707'});w.retire(fid(4),'707');
 w.sql.push(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at,supersedes_seq) VALUES ('rst-4',${q(fid(4))},'restore','L707','707','9707','{}','{"by":"owner","at":"${T}","source":"test"}','owner_request','{}','${T}',(SELECT MAX(seq) FROM tmdb_retirement_decision WHERE film_id=${q(fid(4))}));`);
 // F5: the recorded applicable list is wrong although the anchor set is unchanged (digest matches)
 await w.current(5,{rowOpts:{applicable:['letterboxd','tmdb','wikidata']}});
 // F6: an anchor set that changed after planning: a trusted tmdb row appeared (the recorded digest is the plan-time one)
 await w.current(6,{rowOpts:{planExt:[['letterboxd','A6']]}});w.ext(fid(6),'tmdb','8801');
 // F7: mixed extras of the other namespace: the published plan source still holds (ADR 0269 Decision 4)
 await w.current(7);w.credit(fid(7),pid('tmdb_actor','x7'),'actor',9);
 // F8: no digest recorded at all
 w.filmRow(fid(8)).ext(fid(8),'letterboxd','A8');await w.plan(fid(8),[[pid('actor','p8'),'actor']],{anchor:'A8'});w.credit(fid(8),pid('actor','p8'),'actor',0);w.sql.push(`UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.anchorDigest') WHERE film_id=${q(fid(8))} AND part='film';`);
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 const k=report.classes;
 assert.equal(k['plan_stale:anchor_retired'],1);assert.equal(k['plan_stale:anchor_other_owner'],1);
 assert.equal(k['plan_stale:applicability_changed'],1);assert.equal(k['plan_stale:anchor_set_changed'],1);
 assert.equal(k['plan_unproven:credit_source_not_rederivable']||0,0);assert.equal(k['plan_unproven:anchor_digest_not_recorded'],1);
 assert.equal(k.plan_current,3,'F1, F4 (the retirement was restored) and F7 (mixed extras keep the published source)');
 // the coherent plans are still compared, independent of the class
 assert.equal(report.pairs['plan_stale/tmdb'].films,1);assert.ok(report.pairs['plan_stale/letterboxd'].films>=3);
}

// ======== 3. no plan, pending, typed absence and typed gaps are DISTINCT; a pending row is never hidden by a typed one (P1.3) ========
let sanitized;
{
 const w=World();
 w.credit(fid(1),pid('actor','x'),'actor',0);                                                   // stored credits and no plan rows: "no plan yet"
 w.filmRow(fid(2)).slot(fid(2),{source:'tmdb',status:'not_applicable',reason:'other_credit_source'});
 w.filmRow(fid(3)).slot(fid(3),{status:'not_applicable',reason:'credits_namespace_not_applicable'});
 w.filmRow(fid(4)).slot(fid(4),{status:'complete_with_gaps',reason:'credits_other_namespace',gaps:['credits_other_namespace']});
 w.filmRow(fid(5)).slot(fid(5),{status:'not_applicable',reason:'source_not_applicable'});
 w.filmRow(fid(6)).slot(fid(6),{source:'tmdb',status:'not_applicable',reason:'other_credit_source'}).slot(fid(6),{status:'due',expected:null});   // typed beside PENDING: pending wins
 w.filmRow(fid(7)).slot(fid(7),{status:'needs_attention',expected:null}).slot(fid(7),{source:'tmdb',status:'due',expected:null});
 w.filmRow(fid(8)).slot(fid(8),{status:'complete_with_gaps',reason:'credits_other_namespace',gaps:['credits_other_namespace']}).slot(fid(8),{source:'tmdb',status:'due',expected:null});   // a typed gap beside a pending sibling
 w.filmRow(fid(9)).slot(fid(9),{status:'not_applicable',reason:'SECRET_REASON_9'});                // an arbitrary DB reason: untyped, never a report key
 w.filmRow(fid(10)).slot(fid(10),{status:'complete',expected:null});                                // complete but no expected set
 w.filmRow(fid(11),{status:'identity_disagreement'});                                              // a conflict, typed, not compared
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 const k=report.classes;
 assert.equal(report.accounting.classified,11);
 assert.equal(k.no_plan,1);
 assert.equal(k.no_credit_source,3);assert.equal(k['no_credit_source:other_credit_source'],1);assert.equal(k['no_credit_source:credits_namespace_not_applicable'],1);assert.equal(k['no_credit_source:source_not_applicable'],1);
 assert.equal(k.typed_gap,1);assert.equal(k['typed_gap:credits_other_namespace'],1);
 assert.equal(k.pending_no_expected,3);assert.equal(k['pending_no_expected:due'],2,'F6 (typed sibling) and F8 (typed gap sibling): a typed row never hides pending work');assert.equal(k['pending_no_expected:needs_attention'],1,'needs_attention outranks a due sibling');
 assert.equal(k['plan_incomplete:untyped_outcome'],2,'an unknown reason and a complete row with no expected set');
 assert.equal(k.identity_conflict,1);
 assert.deepEqual(Object.keys(report.pairs),[]);
 assert.ok(!JSON.stringify(report).includes('SECRET_REASON'),'a raw DB reason never becomes a report key');
}

// ======== 4. gaps: one list copied to every slot is counted once; malformed, diverging and unknown gaps are typed ========
{
 const w=World();
 const three=[];for(let i=0;i<120;i++)three.push([pid('actor','g'+i),'actor']);
 const gaps=[{gap:'name_only_credit',name:'Secret Name'},{gap:'name_only_credit',name:'Other Secret'},{gap:'directors_not_recognized'}];
 await w.current(1,{pairs:three,gaps});                                                          // 3 slots, the same list copied to each
 await w.current(2,{gaps:[{gap:'payload_like_identifier_with_data'},'credits_other_namespace']});   // an unknown name is the typed `other_gap`
 await w.current(3,{rawGaps:'{"a":1}'});await w.current(4,{rawGaps:'[{"gap":5}]'});await w.current(5,{rawGaps:'"a bare string"'});
 // diverging copies: slot 1 carries another list
 const six=Array.from({length:60},(_,i)=>[pid('actor','h'+i),'actor']);
 w.filmRow(fid(6)).ext(fid(6),'letterboxd','A6');await w.plan(fid(6),six,{anchor:'A6',gaps:[{gap:'name_only_credit',name:'N'}]});
 w.sql.push(`UPDATE catalog_enrichment_state SET gaps_json='[{"gap":"directors_not_recognized"}]' WHERE film_id=${q(fid(6))} AND slot=1;`);
 six.forEach(([person,role],index)=>w.credit(fid(6),person,role,index));
 w.exec();
 const report=await census(w);
 assert.equal(report.verdict,'consistent',JSON.stringify(report.reasons));
 assert.equal(report.gaps.nameOnlyCredits,2,'two name-only credits in ONE plan of three slots: counted once, not three times');
 assert.equal(report.gaps.byName.name_only_credit,1);assert.equal(report.gaps.byName.directors_not_recognized,1);
 assert.equal(report.gaps.byName.other_gap,1);assert.equal(report.gaps.byName.credits_other_namespace,1);
 assert.equal(report.classes['plan_incomplete:gaps_malformed'],3);assert.equal(report.classes['plan_incomplete:gaps_diverge'],1);
 sanitized=JSON.stringify(report);
 assert.ok(!/Secret Name|Other Secret|payload_like|film:|person:|f00\d\d/.test(sanitized),'the report is aggregate-only: no Film id, Person id, name or free-text identifier');
}

// ======== 5. redirects: resolved on both sides; a chain beyond the hop cap is unknown, never a guess; Film redirect sources excluded ========
{
 const w=World();
 w.filmRow(fid(1)).ext(fid(1),'letterboxd','A1');
 await w.plan(fid(1),[[pid('actor','old'),'actor'],[pid('director','dold'),'director']],{anchor:'A1'});
 w.credit(fid(1),pid('actor','new'),'actor',0).credit(fid(1),pid('director','dnew'),'director',1);
 w.person(pid('actor','old')).person(pid('director','dold'));
 w.sql.push(`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('actor','old'))},${q(pid('actor','new'))},${q(T)});INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('director','dold'))},${q(pid('director','dnew'))},${q(T)});`);
 // F2: a chain of 6 hops, longer than REDIRECT_HOPS
 w.filmRow(fid(2)).ext(fid(2),'letterboxd','A2');await w.plan(fid(2),[[pid('actor','c0'),'actor']],{anchor:'A2'});
 for(let i=0;i<=6;i++)w.person(pid('actor','c'+i));
 w.credit(fid(2),pid('actor','c6'),'actor',0);
 for(let i=0;i<6;i++)w.sql.push(`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('actor','c'+i))},${q(pid('actor','c'+(i+1)))},${q(T)});`);
 // F3 redirect source Film (excluded and counted)
 w.film(fid(3));w.sql.push(`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(fid(3))},${q(fid(1))},${q(T)});`);
 w.exec();
 const report=await census(w);
 assert.equal(report.classes.plan_current,1,'the redirected Film is an exact match');
 assert.equal(report.pairs['plan_current/letterboxd'].redirected,2);assert.equal(report.pairs['plan_current/letterboxd'].missing,0);assert.equal(report.pairs['plan_current/letterboxd'].extra,0);
 assert.equal(report.classes['unknown:redirect_unresolved'],1);
 assert.equal(report.verdict,'unknown');assert.ok(report.reasons.includes('films_unknown'));
 assert.equal(report.accounting.filmRedirectSourcesExcluded,1);assert.equal(report.accounting.cohortAtStart,2);
}

// ======== 6. authority and read failures: STOP or unknown, explicit ========
{
 const w=World();await w.current(1);w.exec();
 const closedCopy=path.join(root,'closed-copy.sqlite');fs.copyFileSync(closed,closedCopy);
 const e=await stops(C.runCensus({read:C.sqliteReplicaReader(closedCopy),now:()=>T}),'authority_not_open');assert.equal(e.details.mode,'r2');
 await stops(C.runCensus({read:async sql=>sql===C.READ_STATEMENTS.marker?[]:[],now:()=>T}),'authority_marker_missing');
 const inner=w.reader();let failedOnce=false;
 const once=await C.runCensus({read:(sql,params)=>{if(sql===C.READ_STATEMENTS.state&&!failedOnce){failedOnce=true;throw new Error('transient');}return inner(sql,params);},now:()=>T,snapshotLevel:'immutable_replica'});
 assert.equal(once.verdict,'consistent');assert.equal(once.accounting.readFailed,0);
 const always=await C.runCensus({read:(sql,params)=>{if(sql===C.READ_STATEMENTS.credits)throw new Error('down');return inner(sql,params);},now:()=>T});
 assert.equal(always.verdict,'unknown');assert.ok(always.reasons.includes('read_failed'));assert.ok(always.reasons.includes('coverage_unaccounted'));assert.equal(always.accounting.classified,0);
 assert.equal(always.classes.no_plan,undefined,'an unread Film is never counted as no_plan or missing');
 await stops(C.runCensus({read:async()=>({nope:1}),now:()=>T}),'read_malformed');
 await stops(C.runCensus({read:async(sql,params)=>({results:await inner(sql,params),meta:{rows_read:1,changes:1}}),now:()=>T}),'read_reported_writes');
 let markerReads=0;
 const moved=await C.runCensus({read:async(sql,params)=>{const rows=await inner(sql,params);if(sql===C.READ_STATEMENTS.marker&&++markerReads===2)return rows.map(row=>({...row,generation:Number(row.generation)+1}));return rows;},now:()=>T});
 assert.equal(moved.verdict,'stop');assert.ok(moved.reasons.includes('marker_changed'));
 assert.throws(()=>C.sqliteReplicaReader(path.join(root,'nope.sqlite')),error=>error.reason==='replica_missing');
}

// ======== 7. consistency (P1.2): the compared rows themselves are the witness; coverage is accounted exactly ========
const build=async(count=20)=>{const w=World();for(let i=1;i<=count;i++)await w.current(i);return w.exec();};
{
 // a payload change the old summary witness could not see: a slot's status flips, count, max(updated_at) and the epoch sum stay equal
 const w=await build();let done=false;
 const report=await C.runCensus({read:watching(w,{anchors:(rows,n)=>{if(!done){done=true;run(w.file,`UPDATE catalog_enrichment_state SET status='due' WHERE film_id=${q(fid(5))} AND part='credits'`);}}}),now:()=>T,pageSize:20});
 assert.equal(report.accounting.unstablePageRetries,1);assert.equal(report.verdict,'observed',JSON.stringify(report.reasons));assert.equal(report.accounting.classified,20);
 assert.equal(report.classes['plan_resumable:slot_pending'],1,'the second attempt sees the new payload');
 // the same change on EVERY collect: never accepted, never classified
 const w2=await build();
 const never=await C.runCensus({read:watching(w2,{anchors:()=>{run(w2.file,`UPDATE catalog_enrichment_state SET expected_json=expected_json||' ' WHERE film_id=${q(fid(7))} AND part='credits'`);}}),now:()=>T,pageSize:20});
 assert.equal(never.verdict,'unknown');assert.ok(never.reasons.includes('moved_unresolved'));assert.equal(never.accounting.movedUnresolved,20);assert.equal(never.accounting.classified,0);assert.equal(never.accounting.filmsRead,0);assert.equal(never.accounting.walkHalted,true);assert.ok(never.reasons.includes('coverage_unaccounted'),'an unstable page ends the walk: no cursor is guessed');
 // a person_redirect that appears between the two collects (the old witness never covered the mappings used)
 const w3=World();w3.filmRow(fid(1)).ext(fid(1),'letterboxd','A1');await w3.plan(fid(1),[[pid('actor','old'),'actor']],{anchor:'A1'});w3.credit(fid(1),pid('actor','new'),'actor',0).person(pid('actor','old'));w3.exec();
 let inserted=false;
 const redirect=await C.runCensus({read:watching(w3,{redirects:()=>{if(!inserted){inserted=true;run(w3.file,`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(pid('actor','old'))},${q(pid('actor','new'))},${q(T)})`);}}}),now:()=>T});
 assert.equal(redirect.accounting.unstablePageRetries,1);assert.equal(redirect.pairs['plan_current/letterboxd'].missing,0,'the retry sees the redirect and the pair matches');
 // a key that is swapped on one read: the two key reads differ, the page is retried
 const w4=await build(5);let swapped=false;
 const swap=await C.runCensus({read:watching(w4,{keys:rows=>{if(!swapped){swapped=true;return rows.map((row,index)=>index===2?{...row,id:'film:f0003a'}:row);}}}),now:()=>T});
 assert.equal(swap.accounting.unstablePageRetries,1);assert.equal(swap.verdict,'observed');
 // a key that is dropped on EVERY read (stable but skipped): coverage is unaccounted, not consistent
 const w5=await build(5);
 const skipped=await C.runCensus({read:watching(w5,{keys:rows=>rows.filter(row=>row.id!==fid(3))}),now:()=>T});
 assert.equal(skipped.verdict,'unknown');assert.ok(skipped.reasons.includes('coverage_unaccounted'));assert.equal(skipped.accounting.filmsRead,4);assert.equal(skipped.accounting.cohortAtStart,5);
 // a duplicated, out-of-order or out-of-range key is a reader fault
 const w6=await build(5);
 await stops(C.runCensus({read:watching(w6,{keys:rows=>[rows[0],rows[0],...rows.slice(1)]}),now:()=>T}),'keys_not_monotonic');
 // a cohort member that vanishes (becomes a redirect source) after the start: the end cohort is smaller
 const w7=await build(6);let vanished=false;
 const gone=await C.runCensus({read:watching(w7,{keys:(rows,n)=>{if(!vanished&&n===1){vanished=true;run(w7.file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(fid(6))},${q(fid(1))},${q(T)})`);}}}),now:()=>T,pageSize:3});
 assert.equal(gone.verdict,'unknown');assert.ok(gone.reasons.includes('coverage_unaccounted'));assert.equal(gone.accounting.cohortAtEnd,5);
 // a Film written during the run INSIDE the pinned range changes the cohort: no timestamp is trusted to call it an addition, so the coverage is unaccounted
 const w8=await build(6);let added=false;
 const grown=await C.runCensus({read:watching(w8,{keys:(rows,n)=>{if(!added&&n===1){added=true;run(w8.file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:f0000',1,${q(FUTURE)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:f0000',1,${q(FUTURE)});`);}}}),now:()=>T,pageSize:3});
 assert.equal(grown.verdict,'unknown');assert.ok(grown.reasons.includes('coverage_unaccounted'));assert.equal(grown.accounting.cohortAtEnd,7);
 // a Film admitted above the pinned high water is counted apart and does not fail the run; a reader without a snapshot earns `observed`, never `consistent`
 const w9=await build(6);let beyond=false;
 const above=await C.runCensus({read:watching(w9,{keys:(rows,n)=>{if(!beyond&&n===1){beyond=true;run(w9.file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:f9000',1,${q(FUTURE)})`);}}}),now:()=>T,pageSize:3});
 assert.equal(above.verdict,'observed',JSON.stringify(above.reasons));assert.equal(above.snapshot.level,'observed');assert.equal(above.snapshot.atomic,false);assert.equal(above.snapshot.coverageIdentity,'count_only_membership_not_proven');
 assert.equal(above.accounting.beyondHighWater.atStart,0);assert.equal(above.accounting.beyondHighWater.atEnd,1);
 // equal counts are not equal membership: one member disappears and another appears inside the range, the counts offset. The verdict is never `consistent` and the identity gap is STATED
 const wo=await build(6);let swappedMember=false;
 const offset=await C.runCensus({read:watching(wo,{keys:(rows,n)=>{if(!swappedMember&&n===1){swappedMember=true;run(wo.file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(fid(6))},${q(fid(1))},${q(T)});INSERT INTO film (id,contract_version,updated_at) VALUES ('film:f0000',1,${q(T)});`);}}}),now:()=>T,pageSize:3});
 assert.equal(offset.accounting.cohortAtStart,offset.accounting.cohortAtEnd);assert.notEqual(offset.verdict,'consistent');assert.equal(offset.snapshot.coverageIdentity,'count_only_membership_not_proven');
 // an OLDER Film touched during the run stays in the cohort and the double collect covers its rows
 const wa=await build(6);let touched=false;
 const touch=await C.runCensus({read:watching(wa,{keys:(rows,n)=>{if(!touched&&n===1){touched=true;run(wa.file,`UPDATE film SET updated_at=${q(FUTURE)} WHERE id=${q(fid(6))};UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id=${q(fid(6))};`);}}}),now:()=>T,pageSize:3});
 assert.equal(touch.verdict,'observed',JSON.stringify(touch.reasons));assert.equal(touch.accounting.cohortAtEnd,6);
 // rows that do not belong: a foreign, duplicated or repeated-identically data row is a reader fault on EVERY collect, caught by membership and key checks, not by counts
 const wf=await build(4);
 const foreign=await stops(C.runCensus({read:watching(wf,{credits:rows=>[...rows,{film_id:'film:f9999',person_id:'person:actor/zz',role:'actor'}]}),now:()=>T}),'row_ownership_violation');assert.equal(foreign.details.kind,'credits');
 await stops(C.runCensus({read:watching(wf,{credits:rows=>[...rows,rows[0]]}),now:()=>T}),'row_duplicate');
 await stops(C.runCensus({read:watching(wf,{state:rows=>[...rows,rows[0]]}),now:()=>T}),'row_duplicate');
 await stops(C.runCensus({read:watching(wf,{anchors:rows=>[...rows,{...rows[0],film_id:'film:f9999'}]}),now:()=>T}),'row_ownership_violation');
 await stops(C.runCensus({read:watching(wf,{redirects:rows=>[...rows,{from_id:'person:actor/unasked',to_person_id:'person:actor/x'}]}),now:()=>T}),'row_ownership_violation');
 await stops(C.runCensus({read:watching(wf,{keys:rows=>[...rows,...rows,...rows,...rows,...rows]}),now:()=>T,pageSize:2}),'page_row_cap_exceeded');
 // an empty first collect while the second sees a key (every attempt): typed unknown, never a crash on a missing last key
 const we=await build(3);
 const flapping=await C.runCensus({read:watching(we,{keys:(rows,n)=>n%2===1?[]:rows}),now:()=>T});
 assert.equal(flapping.verdict,'unknown');assert.ok(flapping.reasons.includes('moved_unresolved'));assert.ok(flapping.reasons.includes('coverage_unaccounted'));assert.equal(flapping.accounting.walkHalted,true);assert.equal(flapping.accounting.classified,0);
 // an EMPTY catalog still runs the closing read; a Film that appears during it is counted apart and the verdict stays consistent
 const empty=World();let appeared=false;
 const zero=await C.runCensus({read:watching(empty,{cohort:(rows,n)=>{if(n===1&&!appeared){appeared=true;run(empty.file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:f0001',1,${q(FUTURE)})`);}}}),now:()=>T});
 assert.equal(zero.cost.byKind.cohort,2,'the closing read is not bypassed for an empty population');
 assert.equal(zero.accounting.cohortAtStart,0);assert.equal(zero.verdict,'observed');assert.equal(zero.accounting.beyondHighWater.atEnd,1);
}

// ======== 8. bounded: pages, statements, rows and ids; cost reported honestly (P2) ========
{
 const w=World();
 for(let i=1;i<=37;i++)await w.current(i);
 w.exec();
 const seen=new Set(),sent=[],inner=w.reader();
 const report=await C.runCensus({read:(sql,params)=>{sent.push(sql);return inner(sql,params);},now:()=>T,pageSize:7,hooks:{afterKeys:async({attempt,ids})=>{if(attempt===1)for(const id of ids)seen.add(id);}}});
 assert.equal(seen.size,37);assert.equal(report.accounting.pages,6);assert.equal(report.accounting.filmsRead,37);assert.equal(report.accounting.classified,37);
 assert.ok(report.cost.statements<=report.cost.statementBudget,'statements within the pinned budget');
 const pinned=new Set(Object.values(C.READ_STATEMENTS));
 assert.ok(sent.every(text=>pinned.has(text)),'every statement sent is one of the pinned texts');
 assert.equal(report.cost.statementsDigest,C.statementsDigest());
 assert.equal(report.cost.rowsReadAvailable,false);assert.equal(report.cost.rowsRead,null,'rows_read is unavailable, not zero, when the reader supplies no measurement');
 assert.ok(report.cost.rowsReturned>0);assert.deepEqual(report.cost.caps,C.pageCaps(7));
 // a reader that measures every statement
 const measured=await C.runCensus({read:async(sql,params)=>({results:inner(sql,params),meta:{rows_read:5}}),now:()=>T,pageSize:50,snapshotLevel:'immutable_replica'});
 assert.equal(measured.cost.rowsReadAvailable,true);assert.equal(measured.cost.rowsRead,5*measured.cost.statements);assert.equal(measured.verdict,'consistent');
 // partial or invalid measurements are never zero and never complete: null, '', negative, NaN and a string are NOT measurements
 for(const bad of [null,'',-1,Number.NaN,'5',undefined]){
  const partial=await C.runCensus({read:async(sql,params)=>({results:inner(sql,params),meta:{rows_read:bad}}),now:()=>T,pageSize:50});
  assert.equal(partial.cost.rowsRead,null,String(bad));assert.equal(partial.cost.rowsReadAvailable,false);assert.equal(partial.cost.rowsReadMeasuredStatements,0);
 }
 let calls=0;
 const some=await C.runCensus({read:async(sql,params)=>({results:inner(sql,params),meta:{rows_read:++calls===1?7:null}}),now:()=>T,pageSize:50});
 assert.equal(some.cost.rowsRead,null);assert.equal(some.cost.rowsReadAvailable,false);assert.equal(some.cost.rowsReadMeasuredStatements,1);assert.equal(some.cost.rowsReadMeasuredLowerBound,7,'one measured statement is a lower bound, not a complete run');
 // a page over a row cap STOPS (never truncates): 60 stored credits at page size 1 (cap 50)
 const heavy=World();await heavy.current(1,{pairs:Array.from({length:60},(_,i)=>[pid('actor','k'+i),'actor'])});heavy.exec();
 const stopped=await stops(C.runCensus({read:heavy.reader(),now:()=>T,pageSize:1}),'page_row_cap_exceeded');assert.equal(stopped.details.kind,'credits');
 // the statement budget is enforced, also as a lower hard cap an authorization sets
 const capped=await stops(C.runCensus({read:inner,now:()=>T,pageSize:7,maxStatements:12}),'statement_budget_exceeded');assert.equal(capped.details.budget,12);
 await stops(C.runCensus({read:inner,now:()=>T,maxStatements:0}),'max_statements_invalid');
 // an absolute cap applies from the FIRST statement: with a cap of 1 exactly one statement is sent before the refusal
 let sentUnderCap=0;
 await stops(C.runCensus({read:(sql,params)=>{sentUnderCap++;return inner(sql,params);},now:()=>T,maxStatements:1}),'statement_budget_exceeded');assert.equal(sentUnderCap,1);
 // payload bounds: an oversized stored fact is not transferred (SQL guard) and stops the run; a response over the byte limit stops it, nothing is truncated
 const fat=World();await fat.current(1);fat.sql.push(`UPDATE catalog_enrichment_state SET expected_json=expected_json||${q(' '.repeat(C.FIELD_BYTES+10))} WHERE film_id=${q(fid(1))} AND part='credits';`);fat.exec();
 const guarded=fat.reader()(C.READ_STATEMENTS.state,[JSON.stringify([fid(1)]),100]).find(row=>row.part==='credits');
 assert.equal(guarded.expected_json,null,'the oversized text never leaves the database');assert.ok(Number(guarded.expected_bytes)>C.FIELD_BYTES);
 const big=await stops(C.runCensus({read:fat.reader(),now:()=>T}),'payload_field_too_large');assert.equal(big.details.field,'expected_bytes');
 // the SQL guard counts UTF-8 BYTES: 40,000 Cyrillic characters are 80,000 bytes and must not pass a 65,536-byte guard that counted characters
 const cyr=World();await cyr.current(1);const name='я'.repeat(40000);cyr.sql.push(`UPDATE catalog_enrichment_state SET gaps_json=${q(JSON.stringify([{gap:'name_only_credit',name}]))} WHERE film_id=${q(fid(1))} AND part='credits';`);cyr.exec();
 assert.ok(name.length<C.FIELD_BYTES&&Buffer.byteLength(name)>C.FIELD_BYTES);
 const cyrRow=cyr.reader()(C.READ_STATEMENTS.state,[JSON.stringify([fid(1)]),100]).find(row=>row.part==='credits');
 assert.equal(cyrRow.gaps_json,null,'a non-ASCII fact over the byte guard never leaves the database');assert.equal(Number(cyrRow.gaps_bytes),Buffer.byteLength(JSON.stringify([{gap:'name_only_credit',name}])));
 assert.equal((await stops(C.runCensus({read:cyr.reader(),now:()=>T}),'payload_field_too_large')).details.field,'gaps_bytes');
 // the response limit counts UTF-8 bytes of the serialized answer, not UTF-16 units
 const lean=World();await lean.current(1);lean.exec();
 {const probe=lean.reader()(C.READ_STATEMENTS.marker).map(row=>({...row,extra:'я'.repeat(100)})),units=JSON.stringify(probe).length,bytes=Buffer.byteLength(JSON.stringify(probe));assert.ok(bytes>units+50);
  await stops(C.runCensus({read:async(sql,params)=>sql===C.READ_STATEMENTS.marker?probe:lean.reader()(sql,params),now:()=>T,maxResponseBytes:units+10}),'response_bytes_exceeded');}
 await stops(C.runCensus({read:lean.reader(),now:()=>T,maxResponseBytes:50}),'response_bytes_exceeded');
 await stops(C.runCensus({read:lean.reader(),now:()=>T,maxResponseBytes:0}),'max_response_bytes_invalid');
 const sized=await census(lean);assert.ok(sized.cost.bytesReturned>0);assert.equal(sized.cost.limits.fieldBytes,C.FIELD_BYTES);assert.equal(sized.cost.limits.responseBytesPerStatement,C.MAX_RESPONSE_BYTES);
 const budget=C.statementBudget(1000,100);assert.ok(budget.maxStatements>=budget.pages*budget.perPage);assert.equal(budget.maxAttempts,2);assert.deepEqual(budget.caps,C.pageCaps(100));
 await stops(census(World(),{pageSize:0}),'page_size_out_of_range');await stops(census(World(),{pageSize:C.PAGE_SIZE_CAP+1}),'page_size_out_of_range');
}

// ======== 9. read-only: the gate, the unchanged database, unreachable from runtime, one pinned operator ========
{
 for(const bad of ['INSERT INTO film VALUES (1)','UPDATE film SET id=1','DELETE FROM film','PRAGMA writable_schema=1','SELECT 1; DROP TABLE film','WITH x AS (SELECT 1) DELETE FROM film','ATTACH DATABASE \'x\' AS y','CREATE TABLE t (a)'])assert.throws(()=>C.assertReadOnly(bad),error=>error.reason==='statement_not_read_only',bad);
 for(const good of Object.values(C.READ_STATEMENTS))assert.equal(C.assertReadOnly(good),good);
 const w=World();await w.current(1);w.exec();
 const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(w.file)).digest('hex');
 const before=digest();await census(w);assert.equal(digest(),before,'a census run leaves the database byte-identical');
 assert.notEqual(spawnSync('sqlite3',['-readonly',w.file,'DELETE FROM film']).status,0,'a read-only sqlite connection refuses a write');
 const source=fs.readFileSync('scripts/catalog-credits-census.mjs','utf8');
 assert.ok(source.includes("['-readonly','-json','-bail',file]"),'the replica reader opens the file read-only');
 assert.deepEqual([...source.matchAll(/from '\.\.\/src\/([^']+)'/g)].map(match=>match[1]),['catalog-enrichment-plan.js'],'the only src import is the pure planner');
 assert.ok(!/\b(fetch|XMLHttpRequest|process\.env)\b/.test(source),'no network, no environment');
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
 for(const file of walk('src').filter(name=>/\.(js|mjs|ts)$/.test(name)))assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census'),file+' must not import the census');
 for(const file of ['wrangler.jsonc','build.mjs'])assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census'),file+' does not reference it');
 assert.match(C.operatorSha256(),/^[0-9a-f]{64}$/);
 for(const kind of ['cohort','keys'])assert.ok(!/updated_at|revision/.test(C.READ_STATEMENTS[kind]),kind+' never classifies a Film by a mutable timestamp or revision');
}

// ======== 10. the operator envelope: arguments, --status, --estimate, a local-only report pinned to the replica bytes ========
{
 assert.throws(()=>C.parseArgs([]),error=>error.reason==='local_replica_required');
 assert.throws(()=>C.parseArgs(['--sqlite','x','--bogus']),error=>error.reason==='unknown_argument');
 assert.throws(()=>C.parseArgs(['--target','iptv']),error=>error.reason==='unknown_argument','there is no production target argument');
 assert.deepEqual(C.parseArgs(['--status']),{mode:'status',sqlite:null,pageSize:C.PAGE_SIZE,maxStatements:null,reportFile:null});
 assert.equal(C.parseArgs(['--sqlite','x','--max-statements','40']).maxStatements,40);
 const out=[];assert.equal(await C.main(['--status'],text=>out.push(text)),0);
 const status=JSON.parse(out.join(''));assert.equal(status.operatorSha256,C.operatorSha256());assert.equal(status.statementsDigest,C.statementsDigest());
 assert.match(status.production,/catalog-credits-census-production/);assert.match(status.production,/does not authorize|Merging neither operator authorizes/i);
 const w=World();await w.current(1);w.exec();
 const est=[];await C.main(['--sqlite',w.file,'--estimate'],text=>est.push(text));
 const estimate=JSON.parse(est.join(''));assert.equal(estimate.cohort,1);assert.ok(estimate.budget.maxStatements>0&&estimate.budget.caps.credits>0);
 const reportFile=path.join(root,'report.json'),printed=[];
 assert.equal(await C.main(['--sqlite',w.file,'--report-file',reportFile],text=>printed.push(text)),0);
 const written=JSON.parse(fs.readFileSync(reportFile,'utf8'));
 assert.equal(written.verdict,'consistent');assert.equal(fs.statSync(reportFile).mode&0o777,0o600);
 assert.equal(written.snapshot.level,'immutable_replica');assert.equal(written.snapshot.atomic,true);assert.equal(written.snapshot.coverageIdentity,'proven_by_immutable_replica');
 assert.equal(written.snapshot.replica.unchangedDuringRun,true);assert.match(written.snapshot.replica.sha256Start,/^[0-9a-f]{64}$/);
 await stops(C.main(['--sqlite',w.file,'--report-file',reportFile],()=>{}),'report_file_exists');
 await stops(C.main(['--sqlite',closed],()=>{}),'authority_not_open');
 // a replica that is not a standalone non-WAL file is refused: hashing the main file cannot witness a WAL
 const sidecar=path.join(root,'side.sqlite');fs.copyFileSync(w.file,sidecar);
 for(const suffix of ['-wal','-shm','-journal']){fs.writeFileSync(sidecar+suffix,'x');assert.throws(()=>C.verifyReplica(sidecar),error=>error.reason==='replica_not_standalone');await stops(C.main(['--sqlite',sidecar],()=>{}),'replica_not_standalone');fs.rmSync(sidecar+suffix);}
 assert.match(C.verifyReplica(sidecar),/^[0-9a-f]{64}$/);
 const walCopy=path.join(root,'wal.sqlite');fs.copyFileSync(w.file,walCopy);run(walCopy,'PRAGMA journal_mode=WAL');for(const suffix of ['-wal','-shm'])fs.rmSync(walCopy+suffix,{force:true});
 assert.throws(()=>C.verifyReplica(walCopy),error=>error.reason==='replica_wal_mode');
 const notDb=path.join(root,'not.sqlite');fs.writeFileSync(notDb,'hello');assert.throws(()=>C.verifyReplica(notDb),error=>error.reason==='replica_not_sqlite');
}
console.log('catalog-credits-census OK');
