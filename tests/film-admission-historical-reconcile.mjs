// AIR-950: offline S9 classifier, real migration indexes, keyset pages, repeatability. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {claimProvenanceOf} from '../src/historical-inferred-claim.js';
import {ALIAS_PAGE_SQL,ALIAS_RANGE_COUNT_SQL,CLAIMS_PAGE_SQL,FILM_PAGE_SQL,LOOKUP_ROW_CAP,REDIRECT_PAGE_SQL,REQUIRED_INDEXES,VALUE_LOOKUP_SQL,acceptLookup,aggregate,classifyCorpus,classifyFilm,comparePasses,estimateCost,reconcilePages} from '../src/film-admission-historical-reconcile.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s9-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text,encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const file=path.join(root,'chain.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
for(const name of REQUIRED_INDEXES)assert.equal(rows(file,`SELECT name FROM sqlite_master WHERE type='index' AND name='${name}'`)[0].name,name);
function plan(sql){
 const result=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+sql.replace(/\?/g,"'x'")+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return result.stdout;
}
assert.match(plan(FILM_PAGE_SQL),/USING INDEX sqlite_autoindex_film_1/);
assert.match(plan(CLAIMS_PAGE_SQL),/INDEX sqlite_autoindex_film_external_id_1/);
assert.doesNotMatch(plan(CLAIMS_PAGE_SQL),/TEMP B-TREE/);
assert.match(plan(ALIAS_PAGE_SQL),/INDEX sqlite_autoindex_film_alias_1/);
assert.match(plan(REDIRECT_PAGE_SQL),/USING INDEX sqlite_autoindex_film_redirect_1/);
assert.match(plan(VALUE_LOOKUP_SQL),/USING INDEX film_external_id_by_scheme_value/);
assert.match(plan(ALIAS_RANGE_COUNT_SQL),/INDEX sqlite_autoindex_film_alias_1/);

const proven=(lid,tmdb)=>JSON.stringify(claimProvenanceOf({entry:{letterboxd:lid,tmdb},basis:'persisted_basis',evidenceKey:'ab'.repeat(32)}));
const loose=JSON.stringify({source:'historical_inferred',rule:'historical_inferred_v1',tmdb:'4'});

function ownLookups(film){
 const map={};
 const trusted=(film.claims||[]).filter(row=>row.scheme==='tmdb'&&row.trusted===1&&row.conflicting===0);
 if(trusted.length===1)map['tmdb:'+trusted[0].value]=[{film_id:film.id,trusted:1,conflicting:0}];
 const lids=new Set();
 for(const row of film.claims||[])if(row.scheme==='letterboxd'&&row.trusted===1&&row.conflicting===0)lids.add(String(row.value));
 for(const code of film.shortCodes||[])if(/^[A-Za-z0-9_-]{1,80}$/.test(code))lids.add(code);
 const historical=/^film:(?!tmdb:)([A-Za-z0-9_-]{1,80})$/.exec(film.id);
 if(historical)lids.add(historical[1]);
 for(const lid of lids){
  const held=(film.claims||[]).some(claim=>claim.scheme==='letterboxd'&&claim.value===lid&&claim.trusted===1&&claim.conflicting===0);
  map['letterboxd:'+lid]=held?[{film_id:film.id,trusted:1,conflicting:0}]:[];
 }
 return map;
}

const films=[
 {id:'film:tmdb:1',canonicalIdentity:'tmdb:1',claims:[{scheme:'tmdb',value:'1',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:tmdb:2',canonicalIdentity:'tmdb:2',claims:[{scheme:'tmdb',value:'2',trusted:1,conflicting:0},{scheme:'tmdb',value:'9',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:abc',canonicalIdentity:'tmdb:3',claims:[{scheme:'tmdb',value:'3',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:def',canonicalIdentity:'tmdb:4',claims:[{scheme:'tmdb',value:'4',trusted:1,conflicting:0},{scheme:'letterboxd',value:'def',trusted:1,conflicting:0,provenanceJson:proven('def','4')}],shortCodes:['def']},
 {id:'film:tmdb:5',canonicalIdentity:'tmdb:5',claims:[{scheme:'tmdb',value:'5',trusted:1,conflicting:0}],shortCodes:['bad value']},
 {id:'film:tmdb:6',canonicalIdentity:'tmdb:6',claims:[{scheme:'tmdb',value:'6',trusted:1,conflicting:0},{scheme:'letterboxd',value:'other',trusted:1,conflicting:0}],shortCodes:['zzz']},
 {id:'film:ghi',canonicalIdentity:null,claims:[],shortCodes:[]},
 {id:'film:tmdb:8',canonicalIdentity:'tmdb:8',claims:[{scheme:'tmdb',value:'8',trusted:1,conflicting:0},{scheme:'letterboxd',value:'hhh',trusted:0,conflicting:0}],shortCodes:[]},
 {id:'film:tmdb:11',canonicalIdentity:'tmdb:11',claims:[{scheme:'tmdb',value:'11',trusted:1,conflicting:0},{scheme:'letterboxd',value:'loose',trusted:1,conflicting:0,provenanceJson:loose}],shortCodes:[]},
];
const classified=classifyCorpus(films,ownLookups);
const byId=Object.fromEntries(classified.map(row=>[row.id,row]));
assert.equal(byId['film:tmdb:1'].disposition,'no_change');
assert.deepEqual(byId['film:tmdb:1'].groups,['lid_absent_allowed']);
assert.equal(byId['film:tmdb:2'].disposition,'conflict');
assert.equal(byId['film:abc'].disposition,'lead');
assert.equal(byId['film:abc'].reason,'historical_id_needs_proof');
assert.equal(byId['film:abc'].proposedLid,'abc');
assert.equal(byId['film:abc'].groups.includes('adr_0184_lead'),false);
assert.equal(byId['film:def'].disposition,'no_change');
assert.equal(byId['film:def'].reason,'inferred_trusted_already_applied');
assert.ok(byId['film:def'].groups.includes('inferred_trusted'));
assert.equal(byId['film:tmdb:5'].reason,'invalid_stored_identifier');
assert.equal(classifyFilm(films[4],{}).reason,'invalid_stored_identifier');
assert.equal(classifyFilm({id:'film:tmdb:5',canonicalIdentity:'tmdb:5',claims:films[4].claims,shortCodes:['eee']},{}).reason,'lookup_incomplete');
assert.equal(byId['film:tmdb:6'].disposition,'conflict');
assert.equal(byId['film:ghi'].reason,'no_trusted_tmdb');
assert.equal(byId['film:tmdb:8'].disposition,'conflict');
assert.equal(byId['film:tmdb:11'].reason,'inferred_provenance_not_writer_shape');
assert.equal(aggregate(classified).candidateCount,0);

const shared=(lid)=>({claims:[{scheme:'tmdb',value:lid==='same'?'21':'22',trusted:1,conflicting:0}],shortCodes:[lid]});
const left={id:'film:tmdb:21',canonicalIdentity:'tmdb:21',...shared('same'),claims:[{scheme:'tmdb',value:'21',trusted:1,conflicting:0}]};
const right={id:'film:tmdb:22',canonicalIdentity:'tmdb:22',claims:[{scheme:'tmdb',value:'22',trusted:1,conflicting:0}],shortCodes:['same']};
const clear={'tmdb:21':[{film_id:'film:tmdb:21',trusted:1,conflicting:0}],'tmdb:22':[{film_id:'film:tmdb:22',trusted:1,conflicting:0}],'letterboxd:same':[]};
const both=classifyCorpus([left,right],film=>film.id==='film:tmdb:21'?{'tmdb:21':clear['tmdb:21'],'letterboxd:same':[]}:{'tmdb:22':clear['tmdb:22'],'letterboxd:same':[]});
assert.deepEqual(both.map(row=>row.reason),['proposed_lid_shared','proposed_lid_shared']);
const renamed=classifyFilm({...left,shortCodes:['xyz']},{'tmdb:21':clear['tmdb:21'],'letterboxd:xyz':[]});
const kept=classifyFilm(left,{'tmdb:21':clear['tmdb:21'],'letterboxd:same':[]});
assert.equal(kept.disposition,'lead');
assert.equal(renamed.disposition,'lead');
assert.equal(aggregate([kept]).leadCount,aggregate([renamed]).leadCount);
assert.equal(kept.id,renamed.id);
assert.throws(()=>comparePasses([kept],[renamed]),/pass_mismatch/);

const ordered=[...classified].sort((a,b)=>a.id<b.id?-1:1);
const report=reconcilePages([ordered.slice(0,3),ordered.slice(3,6),ordered.slice(6)],{pageSize:3,expectedFilms:ordered.length});
assert.equal(report.published.candidateCount,0);
assert.equal(Object.hasOwn(report.published,'candidates'),false);
assert.throws(()=>reconcilePages([ordered.slice(0,3)],{pageSize:3,expectedFilms:ordered.length}),/coverage/);
assert.throws(()=>reconcilePages([[ordered[1],ordered[0]]],{pageSize:2,expectedFilms:2}),/id_order/);
const cost=estimateCost({filmRows:406,claimRows:800,aliasRangeRows:120,redirectRows:0,valueLookups:50});
assert.equal(cost.notABound,true);
assert.equal(cost.boundIfCapsEnforced,406+800+120+50*LOOKUP_ROW_CAP);
assert.equal(estimateCost({filmRows:50001,claimRows:0,aliasRangeRows:0,redirectRows:0,valueLookups:0}).stop,'film_row_stop');
assert.equal(acceptLookup(Array.from({length:LOOKUP_ROW_CAP+1},()=>({film_id:'film:tmdb:1'}))).stop,'lookup_row_cap');

const quote=value=>"'"+String(value).replaceAll("'","''")+"'";
const bbb=proven('bbb','31');
assert.equal(sqlite(file,`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:tmdb:30',1,'tmdb:30','A','2026-12-15T00:00:00Z'),
 ('film:tmdb:31',1,'tmdb:31','B','2026-12-15T00:00:00Z'),
 ('film:tmdb:32',1,'tmdb:32','C','2026-12-15T00:00:00Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('film:tmdb:30','tmdb','30',1,0,NULL),
 ('film:tmdb:31','tmdb','31',1,0,NULL),
 ('film:tmdb:31','letterboxd','bbb',1,0,${quote(bbb)}),
 ('film:tmdb:32','tmdb','32',1,0,NULL);
INSERT INTO film_alias (film_id,kind,value) VALUES
 ('film:tmdb:30','letterboxd_short_code','dup'),
 ('film:tmdb:32','letterboxd_short_code','dup'),
 ('film:tmdb:30','original_title','not a lid');
`).status,0);
const built=[];
let after='';
let aliasVisited=0;
let aliasReturned=0;
for(;;){
 const page=rows(file,`SELECT id, canonical_identity AS canonicalIdentity FROM film WHERE id > ${quote(after)} ORDER BY id LIMIT 2`);
 if(!page.length)break;
 const upper=page.at(-1).id;
 const claims=rows(file,`SELECT film_id, scheme, value, trusted, conflicting, provenance_json FROM film_external_id WHERE film_id > ${quote(after)} AND film_id <= ${quote(upper)} ORDER BY film_id, scheme, value`);
 const aliases=rows(file,`SELECT film_id, value FROM film_alias WHERE film_id > ${quote(after)} AND film_id <= ${quote(upper)} AND kind = 'letterboxd_short_code' ORDER BY film_id, kind, value`);
 aliasVisited+=rows(file,`SELECT COUNT(*) AS n FROM film_alias WHERE film_id > ${quote(after)} AND film_id <= ${quote(upper)}`)[0].n;
 aliasReturned+=aliases.length;
 for(const film of page){
  film.claims=claims.filter(row=>row.film_id===film.id);
  film.shortCodes=aliases.filter(row=>row.film_id===film.id).map(row=>row.value);
  const lookups={};
  const tmdb=film.claims.find(row=>row.scheme==='tmdb'&&Number(row.trusted)===1);
  const tmdbRows=rows(file,`SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme='tmdb' AND value=${quote(tmdb.value)}`);
  assert.equal(acceptLookup(tmdbRows).ok,true);
  lookups['tmdb:'+tmdb.value]=tmdbRows;
  const lids=new Set(film.claims.filter(row=>row.scheme==='letterboxd').map(row=>row.value).concat(film.shortCodes));
  if(/^film:(?!tmdb:)/.test(film.id))lids.add(film.id.slice(5));
  for(const value of lids){
   const found=rows(file,`SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=${quote(value)}`);
   assert.equal(acceptLookup(found).ok,true);
   lookups['letterboxd:'+value]=found;
  }
  built.push({film,lookups});
 }
 after=upper;
}
assert.equal(built.length,3);
assert.ok(aliasVisited>aliasReturned);
const fromSql=classifyCorpus(built.map(row=>row.film),film=>built.find(row=>row.film.id===film.id).lookups);
assert.equal(fromSql.find(row=>row.id==='film:tmdb:31').reason,'inferred_trusted_already_applied');
assert.deepEqual(fromSql.filter(row=>row.id!=='film:tmdb:31').map(row=>row.reason).sort(),['proposed_lid_shared','proposed_lid_shared']);
const published=reconcilePages([fromSql.slice(0,2),fromSql.slice(2)],{pageSize:2,expectedFilms:3}).published;
assert.equal(published.byDisposition.conflict,2);
assert.equal(published.byDisposition.no_change,1);
assert.equal(published.candidateCount,0);
