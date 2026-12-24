// AIR-848 (ADR 0248 decisions 3 to 5, 9 and 12; E1b): the resolver-based binding of published show rows to their canonical film.id, at the EPG publish commit, at Discovery's guarded slot insert
// and replay, and by the Discovery binder. Offline scratch sqlite over the FULL migration chain plus the staged availability-source-refs migration (real tables, real triggers, real indexes).
// Nothing here calls Cloudflare, TMDB, R2 or production D1; the sqlite3-CLI D1 stand-in is the only store.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Binding from '../src/availability-binding.js';
import {captureWriteGuard,resolveFilmIdentityBatch} from '../src/film-aggregate-resolver.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-availability-binding-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=68).sort();
// The numbered availability migration is applied explicitly on the <=68 prefix (its guard requires v68).
const NUMBERED=fs.readFileSync('migrations/0069_availability_source_refs.sql','utf8');
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const plan=(file,query)=>{const r=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+query+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout).replace(/\s+/g,' ');};
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const base=path.join(root,'base.sqlite');
sqlite(base,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(base,OPEN_FILM_PERSON);
sqlite(base,NUMBERED);
sqlite(base,"UPDATE published_epg_authority SET mode='d1', cutover='open'");
let copies=0;
const world=()=>{const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);return file;};
const AT='2026-12-06T10:00:00.000Z';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
// A canonical Film with its claims (tmdb movie id, Letterboxd id), all trusted and unconflicted.
function film(file,id,{tmdb=null,lid=null}={}){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +(tmdb?`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb',${q(tmdb)},1,0);`:'')
  +(lid?`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'letterboxd',${q(lid)},1,0);`:''));
}
function refutes(file,filmId,lid,movie,key){
 sqlite(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(sha(key)),q(filmId),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(movie),"'refutes'","'ratings_diary'","'page_check'",q(sha('root-'+key)),'NULL','NULL',q(AT),"'live'",q('req-'+key),q(AT),'NULL'].join(',')});`);
}
const doc=(films,run)=>({runId:run,updatedAt:AT,watchlistCount:films.length,films});
const member=(id,tmdb,extra={})=>({id,title:'T'+id,...(tmdb?{tmdbId:String(tmdb),tmdbLink:{status:'resolved',link:{type:'movie',id:Number(tmdb)}}}:{}),shows:[{channelId:'c'+id,channel:'C'+id,start:1000+id.length*7+(extra.at||0),end:9000,epgTitle:'T'+id,basis:'title_year',matchReason:null}]});
let runs=0;
async function publish(file,films,{setting='on',binding=Binding,options={}}={}){
 const run='run-'+(runs++);
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),...(setting===null?{}:{AVAILABILITY_SOURCE_REFS:setting})};
 const out=await PublishedEpg.publishGeneration(env,{programmeRunId:run,phase:'published',expectedProgrammeRunId:rows(file,'SELECT programme_run_id AS p FROM published_epg_authority')[0].p,programme:doc(films,run),watchlist:{updatedAt:AT,films:[]}},{now:0,...(binding?{availabilityBinding:binding}:{}),...options});
 return {out,run};
}
const shows=(file,run)=>rows(file,`SELECT film_id, source_lid, source_tmdb, canonical_film_id FROM published_epg_show WHERE programme_run_id=${q(run)} ORDER BY film_id`);
const filmCount=file=>Number(rows(file,'SELECT COUNT(*) AS n FROM film')[0].n);
const attachedOf=list=>Object.fromEntries(list.map(r=>[r.film_id,r.canonical_film_id]));

// ---- 1. The guard is the full captured read-set: every category moves it; nothing else does ----
{
 const file=world();film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 const env={DB:d1Standin(file)};
 const capture=(await resolveFilmIdentityBatch(env,['AAA1','tmdb_101'],{pairVeto:true})).results[0].capture;
 const guard=captureWriteGuard(capture);
 const ok=()=>Number(rows(file,'SELECT CASE WHEN '+guard.sql.replace('?',q(guard.params[0]))+' THEN 1 ELSE 0 END AS ok')[0].ok);
 assert.equal(ok(),1,'a fresh capture passes');
 assert.equal(guard.params.length,1,'one bind');
 const flips=[
  ['trust flip',"UPDATE film_external_id SET trusted=0 WHERE value='AAA1'","UPDATE film_external_id SET trusted=1 WHERE value='AAA1'"],
  ['conflict flag',"UPDATE film_external_id SET conflicting=1 WHERE value='101'","UPDATE film_external_id SET conflicting=0 WHERE value='101'"],
  ['revision bump',"UPDATE canonical_revision SET revision=2 WHERE id='film:a'","UPDATE canonical_revision SET revision=1 WHERE id='film:a'"],
  ['claim removed',"DELETE FROM film_external_id WHERE value='AAA1'","INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','letterboxd','AAA1',1,0)"],
 ];
 for(const [label,apply,undo] of flips){sqlite(file,apply);assert.equal(ok(),0,label+' invalidates the guard');sqlite(file,undo);assert.equal(ok(),1,label+' undone passes again');}
 film(file,'film:rival',{});
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','letterboxd','AAA1',0,0)");
 assert.equal(ok(),0,'a new competing claim row of a queried pair invalidates it');
 sqlite(file,"DELETE FROM film_external_id WHERE film_id='film:rival'");assert.equal(ok(),1);
 refutes(file,'film:a','AAA1','101','guard-ledger');
 assert.equal(ok(),0,'a ledger-only veto with unchanged claims, counts and revisions invalidates it');
 // The Film/Person marker is part of the read-set: held (the only legal move from open) fails the guard.
 const held=world();film(held,'film:a',{tmdb:'101',lid:'AAA1'});
 const heldGuard=captureWriteGuard((await resolveFilmIdentityBatch({DB:d1Standin(held)},['AAA1','tmdb_101'],{pairVeto:true})).results[0].capture);
 const heldOk=()=>Number(rows(held,'SELECT CASE WHEN '+heldGuard.sql.replace('?',q(heldGuard.params[0]))+' THEN 1 ELSE 0 END AS ok')[0].ok);
 assert.equal(heldOk(),1);sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");assert.equal(heldOk(),0,'a marker that is not open fails the guard');
 const other=world();
 assert.equal(Number(rows(other,'SELECT CASE WHEN '+guard.sql.replace('?',q(guard.params[0]))+' THEN 1 ELSE 0 END AS ok')[0].ok),0,'a database that does not hold the captured Film fails the guard');
}

// ---- 2. Publish attachment: both references resolve to the same survivor, written in the copy statement ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});film(file,'film:b',{lid:'BBB2'});film(file,'film:c',{tmdb:'303'});
 const before=filmCount(file);
 const films=[member('AAA1','101'),member('BBB2',null),{id:'tmdb_303',title:'C',tmdbId:'303',shows:[{channelId:'cc',channel:'CC',start:5000,end:6000,epgTitle:'C',basis:'title_year',matchReason:null}]}];
 const {out,run}=await publish(file,films);
 assert.equal(out.authoritative,true);
 assert.deepEqual(attachedOf(shows(file,run)),{AAA1:'film:a',BBB2:'film:b',tmdb_303:null},'a member with lid and tmdb attaches; a lid-only member attaches; a tmdb_<n> key carries no typed reference');
 assert.equal(filmCount(file),before,'no Film is created');
 assert.equal(out.attachment.attached,2);assert.equal(out.attachment.unattached,0);assert.equal(out.attachment.plans,1);
}

// ---- 3. Disagreement, retired, conflict, unsettled, absent, marker not open: NULL, the publish survives ----
{
 const file=world();
 film(file,'film:x',{lid:'XXX1'});film(file,'film:y',{tmdb:'202'});                 // the member's lid belongs to X, its TMDB id to Y
 film(file,'film:z',{tmdb:'303',lid:'ZZZ3'});
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:rival',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','tmdb','303',0,0)");   // competing owner of 303
 film(file,'film:u',{tmdb:'404',lid:'UUU4'});sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE value='404'");   // untrusted claim
 const films=[member('XXX1','202'),member('ZZZ3','303'),member('UUU4','404'),member('NNN5','505')];
 const before=filmCount(file);
 const {out,run}=await publish(file,films);
 assert.equal(out.authoritative,true,'the ordinary publish survives');
 assert.deepEqual(attachedOf(shows(file,run)),{XXX1:null,ZZZ3:null,UUU4:null,NNN5:null},'a lid/TMDB disagreement, a competing owner, an unsettled claim and an absent Film attach nothing');
 assert.equal(shows(file,run).length,4,'every show row is still published, with its references');
 assert.deepEqual(shows(file,run).map(r=>[r.source_lid,r.source_tmdb]),[['NNN5','505'],['UUU4','404'],['XXX1','202'],['ZZZ3','303']].sort((a,b)=>a[0]<b[0]?-1:1).map(([l,t])=>[l,t]).sort(),'references intact');
 assert.equal(filmCount(file),before,'no Film is created');
 assert.equal(out.attachment.attached,0);
 // retired movie id (the owner's retirement ledger): NULL
 const retired=world();
 film(retired,'film:r',{tmdb:'606',lid:'RRR6'});
 sqlite(retired,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('req-r','film:r','retire','RRR6','606','1606','{}','{"by":"owner","at":"${AT}","source":"test"}','owner_request','{}','${AT}')`);
 const r2=await publish(retired,[member('RRR6','606')]);
 assert.deepEqual(attachedOf(shows(retired,r2.run)),{RRR6:null},'a retired movie id attaches nothing');
 // the Film/Person marker held: the resolver is unavailable, the publish survives
 const held=world();film(held,'film:h',{tmdb:'707',lid:'HHH7'});sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 const r3=await publish(held,[member('HHH7','707')]);
 assert.equal(r3.out.authoritative,true);assert.deepEqual(attachedOf(shows(held,r3.run)),{HHH7:null},'a held marker attaches nothing and never aborts the publish');
}

// ---- 4. Identity moves between the resolve and the write: never a stale attachment, the publish survives ----
{
 const swap=(mutate)=>({...Binding,resolveAttachments:async(...args)=>{const result=await Binding.resolveAttachments(...args);mutate();return result;}});
 // 4a. A claim moves A -> B after the resolver read.
 const file=world();film(file,'film:a',{tmdb:'101',lid:'AAA1'});film(file,'film:b',{});
 const {out,run}=await publish(file,[member('AAA1','101')],{binding:swap(()=>sqlite(file,"UPDATE film_external_id SET film_id='film:b' WHERE film_id='film:a' AND value='101'"))});
 assert.equal(out.authoritative,true);assert.deepEqual(attachedOf(shows(file,run)),{AAA1:null},'a claim that moved A to B is never recorded as A');
 assert.equal(out.attachment.attached,1,'it was resolved as attached; the write guard is what refused it');
 // 4b. A ledger-only veto arrives after the resolver read: claims, counts and revisions unchanged.
 const ledger=world();film(ledger,'film:a',{tmdb:'101',lid:'AAA1'});
 const l=await publish(ledger,[member('AAA1','101')],{binding:swap(()=>refutes(ledger,'film:a','AAA1','101','race-veto'))});
 assert.equal(l.out.authoritative,true);assert.deepEqual(attachedOf(shows(ledger,l.run)),{AAA1:null},'a ledger-only veto between resolve and write leaves NULL');
 // 4c. Control: the same publish without a race attaches.
 const control=world();film(control,'film:a',{tmdb:'101',lid:'AAA1'});
 const c=await publish(control,[member('AAA1','101')]);
 assert.deepEqual(attachedOf(shows(control,c.run)),{AAA1:'film:a'});
 // 4d. A veto already present at resolve time: refused by the shared predicate, not by the guard.
 const veto=world();film(veto,'film:a',{tmdb:'101',lid:'AAA1'});refutes(veto,'film:a','AAA1','101','present-veto');
 const v=await publish(veto,[member('AAA1','101')]);
 assert.deepEqual(attachedOf(shows(veto,v.run)),{AAA1:null});assert.equal(v.out.attachment.attached,0,'the shared pair veto refuses the attachment');
}

// ---- 5. The attachment statements are the only new part of the batch: a failure is retried once without them ----
{
 const file=world();film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 const broken={...Binding,attachedCopyStatements:(target,stage,plans)=>[['INSERT INTO no_such_table VALUES (?)',[plans[0]]],...Binding.attachedCopyStatements(target,stage,plans)]};
 const {out,run}=await publish(file,[member('AAA1','101')],{binding:broken});
 assert.equal(out.authoritative,true,'the ordinary publish survives a failing attachment batch');
 assert.equal(out.attachment.fallback,true);
 assert.deepEqual(attachedOf(shows(file,run)),{AAA1:null},'the rows are published reference-only, for the binder');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM published_epg_show')[0].n,1,'nothing of the failed batch remains');
}

// ---- 5b. Plan packing: the EXACT UTF-8 byte length of every plan is at most `maxBytes`; a capture shared across a flush is counted again; a tuple that cannot fit alone is never sent ----
{
 const bytes=text=>new TextEncoder().encode(text).length;
 const cap=(n,fill='x')=>JSON.stringify({g:n,pad:fill.repeat(40)});
 const item=(i,captures,survivor='film:s'+i)=>({lid:'L'+i,tmdb:String(1000+i),survivor,captures});
 const check=(attached,maxBytes,label)=>{
  const {plans,oversize}=Binding.buildPlansDetailed(attached,{maxBytes});
  for(const plan of plans){assert.ok(bytes(plan)<=maxBytes,label+': plan '+bytes(plan)+' > '+maxBytes);const parsed=JSON.parse(plan);for(const t of parsed.t){assert.ok(parsed.c[t[3]]!==undefined&&(t[4]===null||parsed.c[t[4]]!==undefined),label+': tuple indices point at captures of the same plan');}}
  const placed=plans.flatMap(plan=>JSON.parse(plan).t.map(t=>t[0]));
  assert.deepEqual([...placed,...oversize.map(o=>o.lid)].sort(),attached.map(a=>a.lid).sort(),label+': every tuple is either in exactly one plan or oversize');
  return {plans,oversize};
 };
 // capture reuse across a flush: A uses C1, B uses C1 and C2, C uses C2 and C3 (sizes chosen so each flush forces re-adding the shared capture)
 const c1=cap(1),c2=cap(2),c3=cap(3);
 const shared=[item(0,[c1]),item(1,[c1,c2]),item(2,[c2,c3]),item(3,[c3,c1])];
 const roomy=Binding.buildPlansDetailed(shared,{maxBytes:1e6});assert.equal(roomy.plans.length,1);
 const tight=check(shared,bytes(roomy.plans[0])-1,'shared across a flush');assert.ok(tight.plans.length>=2,'a flush happened');
 for(let max=200;max<420;max+=7)check(shared,max,'sweep '+max);
 // multi-byte captures: `.length` would under-count
 const wide=Array.from({length:30},(_,i)=>item(i,['{"g":'+i+',"t":"'+'я'.repeat(30)+'é"}']));
 for(const max of [400,700,1500])check(wide,max,'multi-byte '+max);
 assert.ok(bytes(Binding.buildPlansDetailed(wide,{maxBytes:1e6}).plans[0])>Binding.buildPlansDetailed(wide,{maxBytes:1e6}).plans[0].length,'the fixture is multi-byte');
 // an indivisible tuple larger than the budget is oversize, the others are still packed
 const huge=item(9,['{"g":9,"pad":"'+'z'.repeat(500)+'"}']);
 const mixed=check([item(0,[c1]),huge,item(1,[c2])],300,'oversize');
 assert.deepEqual(mixed.oversize.map(o=>o.lid),['L9'],'the over-budget tuple is reported, not packed');
 assert.equal(Binding.singlePlan(huge,{maxBytes:300}),null);assert.equal(typeof Binding.singlePlan(item(0,[c1]),{maxBytes:300}),'string');
 // randomised
 let seed=7;const rnd=n=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed%n;};
 const pool=Array.from({length:12},(_,i)=>cap(i,'ы'.repeat(1+rnd(30))));
 for(let round=0;round<40;round++){const list=Array.from({length:1+rnd(25)},(_,i)=>item(i,[...new Set([pool[rnd(12)],...(rnd(2)?[pool[rnd(12)]]:[])])]));check(list,150+rnd(900),'random '+round);}
 // the binder statement is null when it cannot fit, and its ACTUAL size is within the cap otherwise
 assert.equal(Binding.binderStatement('r',huge,{maxBytes:300}),null);
 const ok=Binding.binderStatement('r',item(0,[c1]));assert.ok(Binding.statementBytes(ok)<=Binding.ATTACH_STATEMENT_BYTES);
}

// ---- 6. Plans are bounded: many references make several plan statements, each under the statement limit, and every row is written once ----
{
 const file=world();
 const N=140;
 const films=[];
 for(let i=0;i<N;i++){const lid='L'+String(i).padStart(4,'0'),tmdb=String(1000+i);film(file,'film:m'+i,{tmdb,lid});films.push(member(lid,tmdb,{at:i}));}
 const small={...Binding,buildPlansDetailed:attached=>Binding.buildPlansDetailed(attached,{maxBytes:30000})};
 let statements=null;
 const spy={...small,attachedCopyStatements:(t,s,plans)=>(statements=Binding.attachedCopyStatements(t,s,plans))};
 const {out,run}=await publish(file,films,{binding:spy});
 const list=shows(file,run);
 assert.equal(list.length,N);assert.ok(list.every(r=>r.canonical_film_id&&r.canonical_film_id==='film:m'+Number(r.source_tmdb-1000)),'every row attached to its own Film');
 assert.ok(out.attachment.plans>1,'a large stage needs several plan statements (got '+out.attachment.plans+')');
 const bytes=text=>new TextEncoder().encode(text).length;
 for(const [sqlText,params] of statements)assert.ok(bytes(sqlText)+params.reduce((n,p)=>n+bytes(String(p)),0)<PublishedEpg.MAX_STATEMENT_BYTES,'a plan statement stays under the statement limit');
 assert.equal(statements.length,out.attachment.plans+1,'one statement per plan plus the remainder');
 // with the default plan size a statement stays inside the limit as well
 const defaults=[];const probe={...Binding,attachedCopyStatements:(t,s,plans)=>{const out2=Binding.attachedCopyStatements(t,s,plans);defaults.push(...out2);return out2;}};
 await publish(world(),[]);
 const big=world();for(let i=0;i<N;i++)film(big,'film:m'+i,{tmdb:String(1000+i),lid:'L'+String(i).padStart(4,'0')});
 await publish(big,films,{binding:probe});
 for(const [sqlText,params] of defaults)assert.ok(bytes(sqlText)+params.reduce((n,p)=>n+bytes(String(p)),0)<PublishedEpg.MAX_STATEMENT_BYTES,'default plan statement under the limit');
}

// ---- 6b. A plan that cannot fit is never sent: the references are unattached and the publish survives ----
{
 const file=world();film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 const tiny={...Binding,buildPlansDetailed:attached=>Binding.buildPlansDetailed(attached,{maxBytes:40})};
 const {out,run}=await publish(file,[member('AAA1','101')],{binding:tiny});
 assert.equal(out.authoritative,true);assert.deepEqual(attachedOf(shows(file,run)),{AAA1:null});
 assert.equal(out.attachment?.oversize??1,1,'the oversize tuple is reported');
}

// ---- 7. Setting off, absent columns, no module: no binding call, the E1a / legacy behaviour byte for byte ----
{
 let calls=0;
 const spy={...Binding,resolveAttachments:async(...a)=>{calls++;return Binding.resolveAttachments(...a);}};
 for(const setting of [null,'off','ON']){
  const file=world();film(file,'film:a',{tmdb:'101',lid:'AAA1'});
  const {out,run}=await publish(file,[member('AAA1','101')],{setting,binding:spy});
  assert.equal(out.authoritative,true);assert.equal(out.attachment,undefined);
  assert.deepEqual(attachedOf(shows(file,run)),{AAA1:null},'setting '+setting+': no attachment');
 }
 assert.equal(calls,0,'the resolver is never called while the setting is not on');
 // columns absent (the staged migration not applied): the setting alone writes nothing and the resolver is not called
 const legacy=path.join(root,'legacy.sqlite');
 sqlite(legacy,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));sqlite(legacy,OPEN_FILM_PERSON);sqlite(legacy,"UPDATE published_epg_authority SET mode='d1', cutover='open'");
 film(legacy,'film:a',{tmdb:'101',lid:'AAA1'});
 const {out}=await publish(legacy,[member('AAA1','101')],{binding:spy});
 assert.equal(out.authoritative,true);assert.equal(calls,0,'columns absent: the resolver is not called');
 // setting on, columns present, but no binding module in scope: reference-only rows, as in E1a
 const none=world();film(none,'film:a',{tmdb:'101',lid:'AAA1'});
 const n=await publish(none,[member('AAA1','101')],{binding:null});
 assert.deepEqual(attachedOf(shows(none,n.run)),{AAA1:null});assert.equal(n.out.attachment,undefined);
}

// ---- 8. Statement plans: the stage is read by its own index, the show primary key answers the remainder, no scan of the show table ----
{
 const file=world();
 const noScan=(text,label)=>{assert.doesNotMatch(text,/SCAN published_epg_show\b(?! USING)/,label+' does not scan published_epg_show -> '+text);};
 const planned=plan(file,Binding.PLAN_COPY_SQL.replace(/\?/g,"'{\"c\":[],\"t\":[]}'"));
 assert.match(planned,/published_epg_stage_row/,'the plan copy reads the stage rows');
 assert.doesNotMatch(planned,/SCAN s\b(?! USING)/,'the stage is not scanned whole: '+planned);
 noScan(planned,'plan copy');
 const remainder=plan(file,Binding.REMAINDER_COPY_SQL.replace(/\?/g,"'x'"));
 assert.match(remainder,/SEARCH t USING (COVERING )?INDEX sqlite_autoindex_published_epg_show_1 \(programme_run_id=\? AND film_id=\? AND channel_id=\? AND start_ms=\?\)/,'the anti-join is a primary-key seek: '+remainder);
 assert.doesNotMatch(remainder,/SCAN s\b(?! USING)/,'the stage rows are read through their index: '+remainder);
}

// ---- 9. AIR-1005: a publish of today's volume attaches every tuple, in a bounded number of round trips; a failed resolver batch leaves NULL and the publish survives ----
{
 const TUPLES=300,file=world(),wide=n=>'film:'+String(700000+n).padStart(22,'0'),text=[];
 for(let n=0;n<TUPLES;n++)text.push(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${wide(n)}',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${wide(n)}',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${wide(n)}','tmdb','${500000+n}',1,0),('${wide(n)}','letterboxd','Lb${1000+n}',1,0),('${wide(n)}','letterboxd_slug','slug-${n}',1,0);`);
 sqlite(file,'BEGIN;'+text.join('')+'COMMIT;');
 const films=Array.from({length:TUPLES},(_,n)=>member('Lb'+(1000+n),n%60===0?null:String(500000+n)));
 // A publish over a stand-in that records what the resolver costs (the statements sent while `resolveAttachments` runs) and the bytes of every statement; `fail` breaks the nth resolver batch.
 const tapped=async(fail=null)=>{
  const target=path.join(root,'wide-'+(copies++)+'.sqlite');fs.copyFileSync(file,target);
  const trips={n:0,batches:0,resolving:false},bytes=[];
  const db=d1Standin(target,{onQuery:()=>{if(trips.resolving)trips.n++;},onBatch:statements=>{bytes.push(...statements.map(item=>Binding.utf8Bytes(item.text)));if(!trips.resolving)return;trips.n++;if(fail!==null&&++trips.batches===fail)throw new Error('D1_ERROR: storage operation exceeded timeout');}});
  const watched={...Binding,resolveAttachments:async(...args)=>{trips.resolving=true;try{return await Binding.resolveAttachments(...args);}finally{trips.resolving=false;}}};
  const run='run-wide-'+copies,env={DB:db,BUCKET:new MemoryBucket(),AVAILABILITY_SOURCE_REFS:'on'};
  const out=await PublishedEpg.publishGeneration(env,{programmeRunId:run,phase:'published',expectedProgrammeRunId:null,programme:doc(films,run),watchlist:{updatedAt:AT,films:[]}},{now:0,availabilityBinding:watched});
  return {out,shows:shows(target,run),trips:trips.n,maxBytes:Math.max(...bytes)};
 };
 const whole=await tapped();
 assert.equal(whole.out.authoritative,true);
 assert.deepEqual([whole.out.attachment.references,whole.out.attachment.attached,whole.out.attachment.unattached,whole.out.attachment.budgetExhausted],[TUPLES,TUPLES,0,false],JSON.stringify(whole.out.attachment));
 assert.deepEqual(whole.shows.filter(row=>row.canonical_film_id!==wide(Number(row.film_id.slice(2))-1000)),[],'every row carries its own canonical Film');
 assert.ok(whole.trips<=12,'the resolver sends its waves together: '+whole.trips+' round trips');
 assert.ok(whole.maxBytes<=90000,'every statement of the publish is within the byte cap: '+whole.maxBytes);
 assert.ok(whole.out.attachment.statements*2<=Binding.ATTACH_STATEMENT_BUDGET,'the budget holds at least twice this volume: '+whole.out.attachment.statements);
 // One resolver batch fails: every reference it carried stays NULL (at this volume one batch carries all of them), nothing is guessed, and the publish commits every row for the binder to attach later.
 const partly=await tapped(3);
 assert.equal(partly.out.authoritative,true,'the publish survives a failed resolver batch');
 assert.equal(partly.shows.length,TUPLES);
 const nulls=partly.shows.filter(row=>row.canonical_film_id===null).length;
 assert.ok(nulls>0,'the references of the failed batch stay NULL: '+nulls);
 assert.equal(partly.out.attachment.attached,TUPLES-nulls);
 assert.ok(partly.shows.every(row=>row.source_lid!==null),'with their references intact');
 if(process.env.LAP_REPORT)console.log(JSON.stringify({attachment:whole.out.attachment,trips:whole.trips,maxBytes:whole.maxBytes,failed:nulls}));
}
console.log('availability binding (AIR-848): guard exactness per category, publish attachment, disagreement and refusals, identity movement between resolve and write, fallback, bounded plans, off and absent-schema regression, statement plans');
