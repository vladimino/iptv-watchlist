// AIR-950: offline S9 classifier, real migration indexes, keyset pages, repeatability. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {ALIAS_PAGE_SQL,CLAIMS_PAGE_SQL,FILM_PAGE_SQL,PAGE_SIZE,REDIRECT_PAGE_SQL,REQUIRED_INDEXES,VALUE_LOOKUP_SQL,aggregate,classifyFilm,estimateCost,historicalLid,reconcilePages} from '../src/film-admission-historical-reconcile.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s9-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text,encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const file=path.join(root,'chain.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
for(const name of REQUIRED_INDEXES){
 assert.equal(rows(file,`SELECT name FROM sqlite_master WHERE type='index' AND name='${name}'`)[0].name,name);
}
function plan(sql){
 const prepared=sql.replace(/\?/g,"'x'");
 const result=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+prepared+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return result.stdout;
}
assert.match(plan(FILM_PAGE_SQL),/USING INDEX sqlite_autoindex_film_1/);
assert.match(plan(CLAIMS_PAGE_SQL),/INDEX sqlite_autoindex_film_external_id_1/);
assert.doesNotMatch(plan(CLAIMS_PAGE_SQL),/TEMP B-TREE/);
assert.match(plan(ALIAS_PAGE_SQL),/INDEX sqlite_autoindex_film_alias_1/);
assert.match(plan(REDIRECT_PAGE_SQL),/USING INDEX sqlite_autoindex_film_redirect_1/);
assert.match(plan(VALUE_LOOKUP_SQL),/USING INDEX film_external_id_by_scheme_value/);

const inferred=JSON.stringify({source:'historical_inferred',rule:'historical_inferred_v1',tmdb:'4'});
const films=[
 {id:'film:tmdb:1',canonicalIdentity:'tmdb:1',claims:[{scheme:'tmdb',value:'1',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:tmdb:2',canonicalIdentity:'tmdb:2',claims:[{scheme:'tmdb',value:'2',trusted:1,conflicting:0},{scheme:'tmdb',value:'9',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:abc',canonicalIdentity:'tmdb:3',claims:[{scheme:'tmdb',value:'3',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:def',canonicalIdentity:'tmdb:4',claims:[{scheme:'tmdb',value:'4',trusted:1,conflicting:0},{scheme:'letterboxd',value:'def',trusted:1,conflicting:0,provenanceJson:inferred}],shortCodes:['def']},
 {id:'film:tmdb:5',canonicalIdentity:'tmdb:5',claims:[{scheme:'tmdb',value:'5',trusted:1,conflicting:0}],shortCodes:['eee']},
 {id:'film:tmdb:6',canonicalIdentity:'tmdb:6',claims:[{scheme:'tmdb',value:'6',trusted:1,conflicting:0},{scheme:'letterboxd',value:'other',trusted:1,conflicting:0}],shortCodes:['zzz']},
 {id:'film:ghi',canonicalIdentity:null,claims:[],shortCodes:[]},
 {id:'film:tmdb:8',canonicalIdentity:'tmdb:8',claims:[{scheme:'tmdb',value:'8',trusted:1,conflicting:0},{scheme:'letterboxd',value:'hhh',trusted:0,conflicting:0}],shortCodes:[]},
];
const lookupsFor=film=>{
 const map={};
 const add=(scheme,value)=>{map[scheme+':'+value]=[{film_id:film.id,trusted:1,conflicting:0}];};
 const tmdb=film.claims.filter(row=>row.scheme==='tmdb'&&row.trusted===1&&row.conflicting===0).map(row=>row.value);
 if(tmdb.length===1)add('tmdb',tmdb[0]);
 for(const row of film.claims)if(row.scheme==='letterboxd')add('letterboxd',row.value);
 for(const code of film.shortCodes)add('letterboxd',code);
 const lid=historicalLid(film.id);
 if(lid)add('letterboxd',lid);
 return map;
};
const classified=films.map(film=>classifyFilm(film,lookupsFor(film)));
const byId=Object.fromEntries(classified.map(row=>[row.id,row]));
assert.equal(byId['film:tmdb:1'].disposition,'no_change');
assert.deepEqual(byId['film:tmdb:1'].groups,['lid_absent_allowed']);
assert.equal(byId['film:tmdb:2'].disposition,'conflict');
assert.ok(byId['film:tmdb:2'].groups.includes('owner_collision'));
assert.equal(byId['film:abc'].disposition,'s10_candidate');
assert.equal(byId['film:abc'].reason,'historical_film_id_lid');
assert.ok(byId['film:abc'].groups.includes('historical_lid_film'));
assert.equal(byId['film:abc'].groups.includes('adr_0184_repair'),false);
assert.equal(byId['film:def'].disposition,'no_change');
assert.equal(byId['film:def'].reason,'inferred_trusted_already_applied');
assert.ok(byId['film:def'].groups.includes('inferred_trusted'));
assert.equal(byId['film:def'].groups.includes('adr_0184_repair'),false);
assert.equal(byId['film:tmdb:5'].disposition,'s10_candidate');
assert.ok(byId['film:tmdb:5'].groups.includes('adr_0184_repair'));
assert.equal(byId['film:tmdb:6'].disposition,'conflict');
assert.equal(byId['film:ghi'].disposition,'insufficient_evidence');
assert.equal(byId['film:tmdb:8'].disposition,'conflict');
assert.equal(classifyFilm(films[4]).disposition,'insufficient_evidence');
assert.equal(classifyFilm(films[4]).reason,'cross_film_unchecked');

const ordered=[...classified].sort((a,b)=>a.id<b.id?-1:1);
const pages=[ordered.slice(0,3),ordered.slice(3,6),ordered.slice(6)];
const once=reconcilePages(pages,{pageSize:3});
const again=reconcilePages(ordered.map(film=>[film]),{pageSize:1});
assert.deepEqual(again.byDisposition,once.byDisposition);
assert.deepEqual(again.byGroup,once.byGroup);
assert.deepEqual(again.intersections,once.intersections);
assert.deepEqual(again.candidates,once.candidates);
assert.equal(once.byDisposition.s10_candidate,2);
assert.equal(once.byDisposition.conflict,3);
assert.equal(once.byDisposition.no_change,2);
assert.equal(once.byDisposition.insufficient_evidence,1);
assert.equal(once.intersections['historical_lid_film+inferred_trusted'],1);
assert.throws(()=>reconcilePages([[ordered[1],ordered[0]]],{pageSize:2}),/id_order/);
assert.deepEqual(aggregate(classified).candidates,['film:abc','film:tmdb:5']);

const cost=estimateCost({filmRows:406,claimRows:800,aliasRows:100,redirectRows:0,valueLookups:50});
assert.equal(cost.filmPages,Math.ceil(406/PAGE_SIZE));
assert.equal(cost.stop,'continue');
assert.equal(estimateCost({filmRows:50001,claimRows:0,aliasRows:0,redirectRows:0,valueLookups:0}).stop,'film_row_stop');
assert.equal(cost.indexedStatements,cost.filmPages*4+50);
