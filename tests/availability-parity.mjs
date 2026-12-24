// AIR-852 (ADR 0248 decision 13): scripts/availability-parity.mjs on the real migrated schema. Named cases of every row class and legacy outcome, then random identity worlds in which the set-wise SQL
// is compared row by row with the resolver, `resolveAttachments` and `readAvailabilityByFilm`. Offline scratch sqlite only. Deleted with the script by the bridge retirement (E6).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {many} from '../src/film-person-authority.js';
import {aliases} from '../src/film-aggregate.js';
import {resolveAttachments} from '../src/availability-binding.js';
import {readAvailabilityByFilm} from '../src/availability-reader.js';
import {createStatementBudget,resolveFilmIdentityBatch} from '../src/film-aggregate-resolver.js';
import * as Parity from '../scripts/availability-parity.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-availability-parity-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const AT='2026-12-22T10:00:00.000Z',NOW=1000000000000,H=3600000,RUN='run-1';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row)=>'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
let worlds=0;
function world(){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite'),sql=[];
 migratedCopy(file);
 const films=new Set();let ordinal=0,start=0,keys=0;
 const w={
  file,members:[],sql,
  film(id,claims=[]){
   if(!films.has(id)){films.add(id);sql.push(insert('film',{id,contract_version:1,updated_at:AT}),insert('canonical_revision',{kind:'film',id,revision:1,updated_at:AT}));}
   for(const [scheme,value,trusted=1,conflicting=0] of claims)sql.push('INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('+[id,scheme,value,trusted,conflicting].map(q).join(',')+');');
  },
  redirect(from,to){sql.push('INSERT OR IGNORE INTO film_redirect (from_id,to_film_id,at) VALUES ('+[from,to,AT].map(q).join(',')+');');},
  retire(filmId,movie){sql.push(insert('tmdb_retirement_decision',{request_id:'r'+(keys++),film_id:filmId,kind:'retire',lid:'L1',movie_id:movie,tv_id:'9',evidence_json:'{}',confirmation_json:JSON.stringify({by:'owner',at:AT,source:'test'}),origin:'owner_request',payload_json:'{}',recorded_at:AT}));},
  evidence(filmId,lid,movie,polarity,method='page_check',route='ratings_diary'){const key=sha('e'+(keys++));sql.push(insert('film_identity_evidence',{evidence_key:key,film_id:filmId,subject_kind:'letterboxd_lid',subject_value:lid,relation:'same_work',object_kind:'tmdb_movie',object_value:movie,polarity,route,method,source_root:sha('root'+key),observed_at:AT,origin:'live',request_id:'q'+key,recorded_at:AT}));},
  member(filmId,tmdb=null){w.members.push({id:filmId,tmdbId:tmdb,shows:[]});},
  show(filmId,{canon=null,lid=null,tmdb=null,basis}={}){
   const member=w.members.find(item=>item.id===filmId),at=NOW-10*H-(start++)*60000,own=basis||(member?'title_year':'discovery');
   if(member&&own!=='discovery')member.shows.push({channelId:'c1',start:at,end:at+60000});
   sql.push(insert('published_epg_show',{programme_run_id:RUN,film_id:filmId,channel_id:'c1',start_ms:at,end_ms:at+60000,basis:own,source_lid:lid,source_tmdb:tmdb,canonical_film_id:canon}));
   return at;
  },
  admission(id,tmdb){sql.push(insert('discovery_admission',{film_id:id,tmdb_id:tmdb,media_kind:'movie',canonical_identity:'tmdb:'+tmdb,generation:1,state:'current',payload_json:'{}'}));},
  close(){
   const text=JSON.stringify({films:w.members}),half=Math.ceil(text.length/2);
   const all=["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",
    insert('published_epg_generation',{programme_run_id:RUN,phase:'published',published_at:AT,payload_sha256:sha('p'),created_at:AT,discovery_replayed_at:AT}),
    "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+RUN+"',generation=5;",
    ...[text.slice(0,half),text.slice(half)].map((part,index)=>insert('published_epg_document',{programme_run_id:RUN,kind:'programme',ordinal:index,payload_json:part})),
    ...w.members.map(item=>insert('published_epg_member',{programme_run_id:RUN,kind:'programme',ordinal:ordinal++,film_id:item.id})),...sql];
   exec(file,all.join('\n'));
   w.env={DB:d1Standin(file)};w.query=(text,params)=>many(w.env.DB,text,params);
   return w;
  },
 };
 return w;
}
function exec(file,text){const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);}
const big=()=>createStatementBudget(100000);
const slot=row=>row.ch+'|'+row.st;

// The row-by-row proof: class against the reader, unattached reason against the binder's resolver, legacy `aggregate` answer against `aliases(resolver)`.
async function crossCheck(w,label){
 const members=JSON.stringify(w.members.map(item=>[item.id,item.tmdbId]));
 const vetoed=Parity.vetoesOf(await w.query(Parity.VETO_SQL,[RUN,members,'[]']));
 const rows=await w.query(Parity.CTE+'SELECT rw.*,s.source_lid,s.source_tmdb,s.canonical_film_id FROM rw JOIN published_epg_show s ON s.programme_run_id=(SELECT run FROM p) AND s.film_id=rw.f AND s.channel_id=rw.ch AND s.start_ms=rw.st',[RUN,members,JSON.stringify(vetoed)]);
 const stored=[...new Set(rows.map(row=>row.canonical_film_id).filter(Boolean))];
 const shown=new Map();
 for(const id of stored){
  const read=await readAvailabilityByFilm(w.env,[id],{nowMs:NOW,budgetLimit:100000,perFilmMax:5000,requestMax:5000});
  assert.equal(read.http,200,label+': '+id+' '+read.reason);
  shown.set(id,{survivor:read.films[0].survivorFilmId,slots:new Set(read.films[0].shows.map(show=>show.channelId+'|'+show.startMs))});
 }
 const keyOf=async id=>{const {results}=await resolveFilmIdentityBatch(w.env,[id],{budget:big()});const r=results[0];return r.filmId&&aliases(r).storageIds.includes(id)?r.filmId:null;};
 const legacy=new Map();
 for(const id of new Set(rows.flatMap(row=>[row.f,...(row.dt?['tmdb_'+row.dt]:[])])))legacy.set(id,await keyOf(id));
 for(const row of rows){
  const at=label+': '+JSON.stringify(row);
  if(row.source_lid===null&&row.source_tmdb===null)assert.equal(row.cls,'reference_less',at);
  else if(row.canonical_film_id===null){
   assert.equal(row.cls,'unattached',at);
   const out=await resolveAttachments(w.env,[{lid:row.source_lid,tmdb:row.source_tmdb}],{budget:big()});
   assert.equal(row.reason==='awaiting_binder',out.attached.length===1,at+' '+JSON.stringify(out.unattached));
  }else{
   const read=shown.get(row.canonical_film_id);
   assert.equal(row.cls==='attached',read.slots.has(slot(row)),at);
   if(row.cls==='attached')assert.equal(row.ns,read.survivor,at);
  }
  assert.equal(row.lar===null?row.las:null,legacy.get(row.f),at+' aggregate');
  assert.equal(row.dt!==null&&row.ldr===null?row.lds:null,row.dt===null?null:legacy.get('tmdb_'+row.dt),at+' document');
 }
 return rows;
}

// ---- 1. Named cases ----
{
 const w=world();
 const tmdb=(value,...flags)=>['tmdb',value,...flags],lid=(value,...flags)=>['letterboxd',value,...flags];
 w.film('film:same',[tmdb('101'),lid('Same1')]);w.member('Same1','101');
 w.film('film:nodoc',[tmdb('102'),lid('NoDoc1')]);w.member('NoDoc1',null);
 w.film('film:wide',[tmdb('103')]);
 w.film('film:admitted',[tmdb('104')]);w.admission('tmdb_104','104');
 w.film('film:new',[tmdb('105')]);w.film('film:old');w.film('film:older');w.redirect('film:old','film:new');w.redirect('film:older','film:old');
 w.film('film:gone',[tmdb('106')]);w.retire('film:gone','106');
 w.film('film:conflict',[tmdb('107'),lid('Conf1')]);w.film('film:rival',[lid('Conf1',0,0)]);
 w.film('film:veto',[tmdb('108'),lid('Veto1')]);w.member('Veto1','108');w.evidence('film:veto','Veto1','108','refutes');
 w.film('film:a');w.film('film:b',[tmdb('109')]);
 w.film('film:x',[lid('X1')]);w.film('film:y',[lid('Y1')]);
 w.film('film:late',[tmdb('110')]);
 w.film('film:many',Array.from({length:9},(_,index)=>lid('Many'+index)));
 w.show('Same1',{canon:'film:same',lid:'Same1',tmdb:'101'});
 w.show('Same1',{canon:'film:same',tmdb:'101',basis:'discovery'});
 w.show('NoDoc1',{canon:'film:nodoc',lid:'NoDoc1'});
 w.show('tmdb_103',{canon:'film:wide',tmdb:'103'});
 w.show('tmdb_104',{canon:'film:admitted',tmdb:'104'});
 w.show('tmdb_105',{canon:'film:old',tmdb:'105'});
 w.show('tmdb_105',{canon:'film:older',tmdb:'105'});
 w.show('tmdb_106',{canon:'film:gone',tmdb:'106'});
 w.show('tmdb_107',{canon:'film:conflict',tmdb:'107'});
 w.show('Veto1',{canon:'film:veto',lid:'Veto1',tmdb:'108'});
 w.show('tmdb_109',{canon:'film:a',tmdb:'109'});
 w.show('Y1',{canon:'film:x',lid:'X1'});
 w.show('tmdb_110',{tmdb:'110'});
 w.show('tmdb_111',{tmdb:'111'});
 w.show('tmdb_112',{});
 w.show('Many8',{canon:'film:many',lid:'Many8'});
 w.close();
 const rows=await crossCheck(w,'named');
 const by=id=>{const row=rows.find(item=>item.f===id);return [row.cls,row.reason];};
 assert.deepEqual(['Same1','NoDoc1','tmdb_103','tmdb_105'].map(id=>by(id)[0]),Array(4).fill('attached'));
 assert.deepEqual(by('tmdb_106'),['stale','reference_not_authorized']);
 assert.deepEqual(by('tmdb_107'),['stale','competing_owner']);
 assert.deepEqual(by('Veto1'),['stale','identity_evidence_refuted']);
 assert.deepEqual(by('tmdb_109'),['stale','reference_not_authorized']);
 assert.deepEqual(by('tmdb_110'),['unattached','awaiting_binder']);
 assert.deepEqual(by('tmdb_111'),['unattached','reference_absent']);
 assert.deepEqual(by('tmdb_112'),['reference_less','reference_less']);
 assert.deepEqual(by('Many8'),['stale','reference_not_authorized']);
 assert.deepEqual(rows.filter(row=>row.f==='tmdb_105').map(row=>row.ns),['film:new','film:new'],'a row counts for the survivor of its stored Film, over one hop and over two');
 assert.deepEqual([rows.find(row=>row.f==='tmdb_103').wide,rows.find(row=>row.f==='tmdb_104').wide],[1,0]);
 const report=await Parity.runParity(w.query,RUN,{page:4});
 assert.deepEqual(report.invalid,['reference_less_rows'],'one reference-less row and the report does not count');
 assert.equal(Object.values(report.classes).reduce((a,b)=>a+b,0),report.total);
 assert.deepEqual(report.paths.aggregate,{same:7,new:0,withheld:3,other_film:1,none:5});
 assert.deepEqual(report.paths.document,{same:6,new:2,withheld:3,other_film:0,none:5});
 assert.deepEqual(report.regressions.map(line=>[line.path,line.outcome,line.reason]),[['aggregate','other_film',null],['aggregate','withheld','awaiting_binder'],['document','withheld','awaiting_binder']]);
 assert.equal(report.vetoed,1);
}

// ---- 2. A clean run passes; a legacy answer on another Film, a duplicate slot, a document difference and a moved pin do not ----
{
 const clean=()=>{const w=world();w.film('film:x',[['letterboxd','X1'],['tmdb','1']]);w.film('film:y',[['letterboxd','Y1']]);w.member('X1','1');w.show('X1',{canon:'film:x',lid:'X1',tmdb:'1'});return w;};
 const ok=await Parity.runParity(clean().close().query,RUN);
 assert.deepEqual([ok.pass,ok.valid,ok.moved,ok.paths.aggregate.same,ok.films.map(line=>line.outcome)],[true,true,[],1,['same','same']]);
 // A row whose legacy key belongs to another Film than the one it is attached to.
 const other=clean();other.show('Y1',{canon:'film:x',lid:'X1',basis:'discovery'});
 const otherReport=await Parity.runParity(other.close().query,RUN);
 assert.deepEqual([otherReport.pass,otherReport.valid,otherReport.regressions.map(line=>line.outcome)],[false,true,['other_film']]);
 const twice=clean();twice.show('tmdb_1',{canon:'film:x',tmdb:'1'});twice.close();
 exec(twice.file,"UPDATE published_epg_show SET start_ms=(SELECT start_ms FROM published_epg_show WHERE film_id='X1') WHERE film_id='tmdb_1';");
 assert.deepEqual((await Parity.runParity(twice.query,RUN)).invalid,['duplicate_slots']);
 const drift=clean().close();exec(drift.file,"DELETE FROM published_epg_show;");
 assert.deepEqual((await Parity.runParity(drift.query,RUN)).invalid,['skipped_rows','document_rows_differ']);
 // Each kind of movement between the two captures: a new claim, a new ledger row's film-level veto input, a bind.
 for(const [change,expected] of [["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:y','letterboxd','X1',0,0);",['identity']],["UPDATE published_epg_authority SET generation=6;",['authority']],["UPDATE published_epg_show SET canonical_film_id='film:y';",['rows','identity']]]){
  const w=clean().close();let done=false;
  const query=async(text,params)=>{const out=await w.query(text,params);if(text===Parity.FILMS_SQL&&!done){done=true;exec(w.file,change);}return out;};
  const report=await Parity.runParity(query,RUN);
  assert.deepEqual([report.moved,report.invalid,report.pass],[expected,['pin_moved'],false],change);
 }
}

// ---- 3. Random identity worlds: the set-wise SQL equals the resolver, the binder and the reader on every row ----
let seed=852;
const rnd=n=>{seed=(seed*1103515245+12345)%2147483648;return Math.floor(seed/65536)%n;};
const seen=new Set();
for(let round=0;round<4;round++){
 const w=world(),films=Array.from({length:14},(_,index)=>'film:f'+index),owner=new Map();
 for(const id of films)w.film(id);
 const values=[...Array.from({length:12},(_,index)=>['tmdb',String(200+index)]),...Array.from({length:12},(_,index)=>['letterboxd','R'+index]),['tmdb_tv','300'],['letterboxd_slug','slug']];
 for(const [scheme,value] of values){
  const first=films[rnd(films.length)];
  if(rnd(8)){w.film(first,[[scheme,value,1,0]]);owner.set(scheme+value,first);}
  if(!rnd(7))w.film(films[rnd(films.length)],[[scheme,value,rnd(2),1]]);
  if(!rnd(9))w.film(films[rnd(films.length)],[[scheme,value,0,0]]);
 }
 for(let i=0;i<4;i++){const from=films[rnd(films.length)],to=films[rnd(films.length)];if(from!==to)w.redirect(from,to);}
 w.retire(films[0],String(200+rnd(12)));
 for(let i=0;i<8;i++){const own=[...owner].find(([key],index)=>key.startsWith('letterboxd')&&index>=rnd(12)+8);if(own)w.evidence(own[1],own[0].slice(10),String(200+rnd(12)),['refutes','restricts','asserts'][rnd(3)]);}
 for(let i=0;i<8;i++)w.member('R'+i,rnd(4)?String(200+rnd(12)):null);
 for(let i=0;i<45;i++){
  const l='R'+rnd(12),t=String(200+rnd(12)),byLid=rnd(2),id=byLid?l:'tmdb_'+t,kind=rnd(6);
  const lidRef=byLid||!kind?l:null,tmdbRef=!byLid||!kind?t:null;
  const natural=owner.get(byLid?'letterboxd'+l:'tmdb'+t)||null;
  w.show(id,{lid:lidRef,tmdb:tmdbRef,canon:rnd(5)?natural:rnd(2)?films[rnd(films.length)]:null,basis:'discovery'});
 }
 for(const row of await crossCheck(w.close(),'random '+round))seen.add(row.cls+':'+(row.reason??''));
}
for(const needed of ['attached:','stale:reference_not_authorized','stale:competing_owner','unattached:awaiting_binder'])assert.ok(seen.has(needed),needed+' was not generated: '+[...seen]);

// ---- 4. Read only, and nothing in the Worker reaches it ----
for(const [name,text] of Object.entries(Parity))if(typeof text==='string'){assert.match(text,/^(WITH RECURSIVE|SELECT) /,name);assert.doesNotMatch(text,/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA)\b/,name);}
for(const name of fs.readdirSync('src').filter(item=>item.endsWith('.js')))assert.ok(!fs.readFileSync('src/'+name,'utf8').includes('availability-parity'),name);
console.log('availability-parity: ok '+[...seen].sort().join(' '));
