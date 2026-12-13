// Section 5 (races between plan and commit) of the historical inferred claim suite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import * as V from '../src/claim-ledger-veto.js';
import {fenced} from '../src/canonical-mutations.js';
import {sqliteSync} from './sqlite-session.mjs';
import * as H from '../src/historical-inferred-claim.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {readAcceptedPairDecision,readHistoricalPairState} from '../src/claim-ledger-veto.js';
import {database as dbOf} from '../src/film-person-authority.js';
import {U,root,sqlite,rows,one,template,VERIFY,EMPTY,BASELINE,database,envOf,q,sha,T,FID,seedFilm,evidenceSql,legacyRestrict,REQ,ext,SRC_REF,BASIS,ENTRY,putDoc,getDoc,seedRetained,FROZEN,freezeOf,world,plan,apply,claims,histRows,completeIndex,authorityOf,receipts,snapshot,hookAfterPlan,memProgress,CORR,correct,writeOne} from './historical-inferred-claim-support.mjs';

// --- 5. P1.1 races between plan and commit: zero claim/evidence writes, no silent replan ---
{
 const RACES=[
  ['source document changed',"UPDATE ratings_document SET etag='"+sha('moved')+"' WHERE key='letterboxd/facts/links.json'"],
  ['source record changed',"UPDATE ratings_document SET etag='"+sha('moved2')+"' WHERE key='letterboxd/facts/films/lb-L1.json'"],
  ['generation moved (held)',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1"],
  ['late competitor on the code',evidenceSql({key:sha('late-c'),lid:'B2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'late'})],
  ['late veto',evidenceSql({key:sha('late-v'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:'late-v'})],
  ['film revision moved',"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID(1)+"',1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1"],
  ['film facts changed',"UPDATE film SET original_title='Changed' WHERE id='"+FID(1)+"'"],
 ];
 for(const [name,sql] of RACES){
  const file=world();const before=snapshot(file);
  const fp=await freezeOf([ENTRY(1)]);
  const r=await H.applyHistoricalInferredClaim(hookAfterPlan(file,sql),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true});
  assert.notEqual(r.state,'written','race "'+name+'" must not write: '+JSON.stringify(r));
  assert.equal(claims(file).length,0,name);assert.equal(histRows(file),0,name);assert.equal(receipts(file),0,name);
 }
 // pins: an approved item whose fresh plan differs (here: the Film's stored facts) is a `drift` refusal before any batch
 const file=world();const fp=await freezeOf([ENTRY(1)]);
 const pl=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin});
 const pins=H.pinsOf(pl);
 {const idx=getDoc(file,'letterboxd/facts/links.json');idx['letterboxd:UNRELATED']='lb-unrelated';putDoc(file,'letterboxd/facts/links.json',idx);}
 const d=await apply(file,1,{fp,expect:pins,noReplay:true});assert.equal(d.state,'refused');assert.equal(d.reason,'drift');assert.equal(claims(file).length,0);
}

// P1.1a: the uniqueness answer carries the witness it was read under, and the write asserts it
{
 const raw={name:'Title 1',year:2001};
 const file=world();
 let v=(await plan(file,1,{entry:{raw},candidates:async()=>({complete:true,ids:['1']})})).result;assert.equal(v.reason,'candidate_index_incomplete');
 // stale: the cached answer predates a same-title/year Film that arrived afterwards
 const cached=await completeIndex(['1'],file)({year:2001});
 seedFilm(file,9,{title:'Title 1',year:2001});
 v=(await plan(file,1,{entry:{raw},candidates:async()=>cached})).result;assert.equal(v.reason,'candidate_index_stale');
 // late: the answer is current at plan time, a competing Film lands between the plan and the batch -> the batch fails whole
 const f2=world();const fp=await freezeOf([ENTRY(1,{raw})]);
 const st=hookAfterPlan(f2,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:77',2,'tmdb:77','Title 1','"+U+"');INSERT INTO film_metadata (film_id,schema_version,genres_json,payload_json,year,updated_at) VALUES ('film:tmdb:77',1,'[]','{}',2001,'"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:77','tmdb','77',1,0,NULL);");
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f2),noReplay:true});
 assert.notEqual(r.state,'written',JSON.stringify(r));assert.equal(claims(f2).length,0);assert.equal(histRows(f2),0);
}
// P1.2c: the witness is the EXACT read-set, not a checksum. A trusted Film of the same year whose title changes between the plan and the commit to a title of the SAME length, first and last code point as before
// ('Tilde 1' -> 'Title 1': identical count, total length and edge checksums) now makes the pair have two candidates; the guarded commit must refuse it. So must a moved trusted TMDB ownership with every title unchanged.
for(const [label,seed,mutate] of [
 ['same-length rename',{title:'Tilde 1'},"UPDATE film SET original_title='Title 1' WHERE id='film:tmdb:5';"],
 ['untrusted same-title Film becomes a trusted owner (every title unchanged)',{title:'Title 1',ids:[['tmdb','5',0,0]]},"UPDATE film_external_id SET trusted=1 WHERE film_id='film:tmdb:5' AND scheme='tmdb';"],
 ['trusted ownership moves to another Film (every title unchanged)',{title:'Tilde 1'},"UPDATE film_external_id SET film_id='film:tmdb:6' WHERE film_id='film:tmdb:5' AND scheme='tmdb';"],
 ['titles swapped between two Films (the exact read-set moved: fail closed)',{title:'Tilde 1'},"UPDATE film SET original_title='Tilde 2' WHERE id='film:tmdb:5';UPDATE film SET original_title='Tilde 1' WHERE id='film:tmdb:6';"],
]){
 const f=world();seedFilm(f,5,{year:2001,...seed});seedFilm(f,6,{title:'Tilde 2',year:2001});
 const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const st=hookAfterPlan(f,mutate);
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f),noReplay:true});
 assert.equal(r.state,'refused',label+': '+JSON.stringify(r));assert.equal(r.reason,'moved_during_commit',label);assert.equal(claims(f).length,0,label);assert.equal(histRows(f),0,label);
}
// the same exact read-set survives unrelated writes: another LID write and a Film revision of a different year leave the pair provable
{
 const f=world();seedFilm(f,5,{title:'Tilde 1',year:2001});seedFilm(f,8,{title:'Other',year:1999});
 const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const st=hookAfterPlan(f,"UPDATE film SET updated_at='2026-12-01T00:00:00.000Z' WHERE id='film:tmdb:8';UPDATE film SET original_title='Another' WHERE id='film:tmdb:8';");
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f),noReplay:true});
 assert.equal(r.state,'written',JSON.stringify(r));
}
// a year too large to witness is not provable
{
 const f=world();const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const v=(await plan(f,1,{entry:{raw:{name:'Title 1',year:2001}},candidates:async()=>({complete:true,ids:['1'],witness:{count:1,text:'x'}})})).result;
 assert.equal(v.reason,'candidate_index_stale','a forged or outdated witness text never equals the stored read-set');
}
console.log('section 5 ok');
