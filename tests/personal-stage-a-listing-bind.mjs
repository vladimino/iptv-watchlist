import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903: Stage A flip listingParity reads the listing catalogue through createPublishedBinding.
// The published binding exposes only bind() on prepare(); first()/all() exist on the bound statement.
// This file uses the real createPublishedBinding over a sqlite adapter. It does not use d1Standin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPublishedBinding} from '../scripts/published-epg-production.mjs';
import {readListingCapability,LISTING_CATALOGUE_SQL,LISTING_OBJECTS} from '../src/watchlist-d1.js';
import {listingParity,activateListingCapture,readListingEvidenceState,LISTING_PIN_SQL} from '../src/watchlist-listing-evidence.js';
import {LISTING_SQL,predecessorSql} from './personal-g1-numbered.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-a-listing-bind-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});

const literal=value=>{
 if(value===undefined)throw new Error('D1_TYPE_ERROR: undefined bound');
 if(value==null)return 'NULL';
 if(typeof value==='number'){if(!Number.isFinite(value))throw new Error('bad number');return String(value);}
 if(typeof value==='boolean')return value?'1':'0';
 return "'"+String(value).replace(/'/g,"''")+"'";
};
const render=(sql,params=[])=>{
 let index=0;
 const text=params.length?sql.replace(/\?/g,()=>{if(index>=params.length)throw new Error('missing parameter');return literal(params[index++]);}):sql;
 if(index!==params.length)throw new Error('parameter count');
 return text;
};
const sqlite=(file,text,json=false)=>{
 const result=sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
 if(result.status!==0)throw new Error(result.stderr.trim()||'sqlite failed');
 return result.stdout;
};
const rowsOf=(file,sql,params=[])=>{
 const out=sqlite(file,render(sql,params)+';',true).trim();
 return out?JSON.parse(out):[];
};
const adapterFor=file=>({
 async get(sql,params=[]){return rowsOf(file,sql,params)[0]??null;},
 async all(sql,params=[]){return rowsOf(file,sql,params);},
 async run(sql,params=[]){sqlite(file,render(sql,params)+';');},
 async readBatch(statements){return statements.map(text=>rowsOf(file,text));},
 async executeRendered(statements){sqlite(file,statements.map(text=>String(text).replace(/;?\s*$/,';')).join('\n'));},
});

const open=()=>{
 const file=path.join(root,'db-'+fs.readdirSync(root).length+'.sqlite');
 sqlite(file,predecessorSql());
 sqlite(file,LISTING_SQL);
 return file;
};

const sealedFile=open();
const pointer=rowsOf(sealedFile,'SELECT version FROM watchlist_current WHERE id=1')[0];
assert.equal(Number.isInteger(Number(pointer?.version)),true);
sqlite(sealedFile,`INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'sealed',1,${Number(pointer.version)},'2026-12-19T00:00:00.000Z');`);

const sealed=createPublishedBinding(adapterFor(sealedFile));
const prepared=sealed.prepare(LISTING_CATALOGUE_SQL);
assert.deepEqual(Object.keys(prepared),['bind']);
assert.equal(typeof prepared.first,'undefined');
assert.equal(typeof prepared.all,'undefined');
assert.throws(()=>prepared.first(),TypeError);
assert.throws(()=>prepared.all(),TypeError);

const catalogue=(await sealed.prepare(LISTING_CATALOGUE_SQL).bind().all()).results;
assert.equal(catalogue.length,LISTING_OBJECTS.length);

const pinPrepared=sealed.prepare(LISTING_PIN_SQL);
assert.deepEqual(Object.keys(pinPrepared),['bind']);
assert.equal(typeof pinPrepared.first,'undefined');
assert.equal(typeof pinPrepared.all,'undefined');
assert.throws(()=>pinPrepared.first(),TypeError);
const pinRow=await sealed.prepare(LISTING_PIN_SQL).bind().first();
assert.equal(pinRow.mode,'sealed');
assert.equal((await readListingEvidenceState(sealed)).state,'sealed');
assert.equal((await readListingEvidenceState({DB:sealed},{expectedGeneration:1})).state,'sealed');

const capability=await readListingCapability(sealed);
assert.deepEqual(capability,{ok:true,present:true,mode:'sealed',generation:1,capturedThrough:Number(pointer.version)});
assert.deepEqual(await readListingCapability({DB:sealed}),capability);

const parity=await listingParity({DB:sealed},{legacyFacts:[]});
assert.equal(parity.ok,true,JSON.stringify(parity));
assert.equal(parity.missing,0,JSON.stringify(parity));

const rowlessFile=open();
const rowless=createPublishedBinding(adapterFor(rowlessFile));
assert.deepEqual(await readListingCapability(rowless),{ok:false});
const activated=await activateListingCapture(rowless,{expectedPointerVersion:Number(rowsOf(rowlessFile,'SELECT version FROM watchlist_current WHERE id=1')[0].version),now:Date.parse('2026-12-19T00:00:00.000Z')});
assert.deepEqual(activated,{ok:true,mode:'capture',generation:0,capturedThrough:Number(rowsOf(rowlessFile,'SELECT version FROM watchlist_current WHERE id=1')[0].version)});
assert.equal((await readListingCapability(rowless)).mode,'capture');

const d1=fs.readFileSync(new URL('../src/watchlist-d1.js',import.meta.url),'utf8');
const listing=fs.readFileSync(new URL('../src/watchlist-listing-evidence.js',import.meta.url),'utf8');
const flip=fs.readFileSync(new URL('../src/personal-baseline-stage-a-cutover.js',import.meta.url),'utf8');
assert.equal((d1.match(/LISTING_CATALOGUE_SQL\)\.all\(/g)||[]).length,0,'readListingCapability must bind the catalogue SELECT');
assert.equal((listing.match(/LISTING_CATALOGUE_SQL\)\.all\(/g)||[]).length,0,'activateListingCapture must bind the catalogue SELECT');
assert.match(d1,/LISTING_CATALOGUE_SQL\)\.bind\(\)\.all\(/);
assert.match(listing,/LISTING_CATALOGUE_SQL\)\.bind\(\)\.all\(/);
assert.equal((listing.match(/LISTING_PIN_SQL\)\.first\(/g)||[]).length,0,'readListingEvidenceState must bind the pin SELECT');
assert.match(listing,/LISTING_PIN_SQL\)\.bind\(\)\.first\(/);
const reader=listing.slice(listing.indexOf('export async function readListingEvidenceState'),listing.indexOf('export async function everListed'));
assert.equal(reader.includes('readListingCapability'),false,'GET listing pin does not catalogue sqlite_master');
assert.equal(reader.includes('LISTING_CATALOGUE_SQL'),false);
assert.match(flip,/listingParity\(\{DB:db\}/);

console.log('personal-stage-a-listing-bind ok');
