// AIR-1122 (ADR 0273, amendment of 25 December 2026): the owner commit writes a title variant as a `film_alias` and removes it again, and links a series.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {mutateFilm} from '../src/canonical-mutations.js';
import {commit,ownerReviewRevision} from '../src/owner-review-d1.js';
import {filmSearchIndexReadback,measureStatements} from '../src/film-search-index-writer.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';
import {filmSearchResponse} from '../src/film-search-reader.js';
import {displayTitles} from '../src/canonical-read-model.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-index-owner-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const template=path.join(root,'template.sqlite');
sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,OPEN);
const T='2026-12-06T10:00:00.000Z';
let copies=0;
function fresh(options={}){
 const file=path.join(root,'o-'+(copies++)+'.sqlite');
 fs.copyFileSync(template,file);
 const batches=[];
 const db=d1Standin(file,{...options,onBatch:async list=>{batches.push(list.map(item=>item.text??item.sql));if(options.onBatch)await options.onBatch(list,batches);}});
 return {file,db,env:{DB:db,BUCKET:new MemoryBucket()},batches};
}
const ID=(n=603)=>'film:tmdb:'+n;
const seed=(env,n,title,extra={})=>mutateFilm(env,{id:ID(n),expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:title,externalIds:[{scheme:'tmdb',value:String(n),trusted:true}],aliases:extra.aliases||[]}});
const loc=value=>({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
const person=value=>({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T},aliases:[],nameReviews:[],localizationConflicts:[],roleLinks:[]});
const generationOf=file=>Number(rows(file,'SELECT generation g FROM owner_review_authority WHERE id=1')[0].g);
const document=(films={},people={})=>({contractVersion:1,films,people});
const save=async(f,films,people)=>commit(f.env,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(films,people)});
const exact=async(f,id,input)=>(await filmSearchIndexReadback(f.env.DB,{filmId:id,...input})).state;
const variant=value=>({kind:'title',value,provenance:{source:'owner',authority:'owner',added:'alias',requestId:'r-'+value}});
const entry=(value,aliases=[])=>({localization:value?loc(value).localization:null,aliases:aliases.map(variant)});
const ownerRows=file=>rows(file,'SELECT kind,source_key,identity_link,identity_state FROM owner_review_entry ORDER BY kind,source_key');
const ownerAliases=(file,id)=>rows(file,`SELECT value FROM film_alias WHERE film_id='${id}' AND kind='owner_title' ORDER BY value`).map(row=>row.value);
const revision=(file,id)=>Number(rows(file,`SELECT revision r FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0]?.r??0);

// A variant is a film_alias of the commit that saved it, searchable then, and leaves with its owner entry's variant.
{
 const f=fresh();
 await seed(f.env,603,'The Matrix',{aliases:[{kind:'title',value:'Matrix'}]});
 const before=revision(f.file,ID());
 let out=await save(f,{tmdb_603:entry('Матрица',['Матричка'])});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerAliases(f.file,ID()),['Матричка']);
 assert.equal(revision(f.file,ID()),before+1,'other Film writers see the change');
 assert.equal(await exact(f,ID(),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:['Matrix','Матричка']}),'exact');
 out=await save(f,{tmdb_603:entry('Матрица',['Матричка'])});
 assert.equal(revision(f.file,ID()),before+1,'an unchanged variant is not written again');
 out=await save(f,{tmdb_603:entry('Матрица')});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerAliases(f.file,ID()),[],'a variant removed from the owner entry is deleted');
 assert.equal(await exact(f,ID(),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:['Matrix']}),'exact','and leaves the index');
 assert.equal(rows(f.file,`SELECT COUNT(*) n FROM film_alias WHERE film_id='${ID()}' AND kind='title'`)[0].n,1,'no other alias is touched');
 out=await save(f,{tmdb_603:entry(null,['Только вариант'])});
 assert.equal(out.ok,true,JSON.stringify(out));
 await save(f,{});
 assert.deepEqual(ownerAliases(f.file,ID()),[],'removing the whole entry removes its variants');
}

// The default reads a visitor makes: the Film page and catalogue search both answer the saved variant.
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 assert.equal((await save(f,{tmdb_603:entry('Матрица',['Матричка'])})).ok,true);
 const page=await filmDetailVerdict(f.env,'tmdb_603');
 assert.deepEqual(page.sections.metadata.otherTitles,['Матричка'],JSON.stringify(page));
 const found=await filmSearchResponse(f.env,{q:'Матричка'});
 assert.deepEqual([found.http,found.body.items?.map(item=>item.filmId)],[200,[ID()]],JSON.stringify(found.body));
}

// Without the 0060 index tables the variant is still written.
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 sqlite(f.file,'DROP TABLE film_search_term;DROP TABLE film_search_sort;');
 const out=await save(f,{tmdb_603:entry(null,['Матричка'])});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerAliases(f.file,ID()),['Матричка']);
}

// AIR-1160: the only Russian title is the owner's. Taking it back leaves no owner value, so the Film page and search fall back to the original.
{
 const f=fresh();
 await seed(f.env,603,'Lost in Space');
 assert.equal((await save(f,{tmdb_603:entry('тест')})).ok,true);
 assert.equal((await filmSearchResponse(f.env,{q:'тест'})).body.items.length,1);
 assert.equal((await save(f,{tmdb_603:entry(null)})).ok,true);
 assert.equal((await filmSearchResponse(f.env,{q:'тест'})).body.items.length,0,'the removed title is not found any more');
 assert.equal((await displayTitles(f.env,[ID()])).titles.get(ID()).value,null,'no Russian title: the pages show the original');
 assert.doesNotMatch(JSON.stringify(await filmDetailVerdict(f.env,'tmdb_603')),/тест/);
 assert.equal(await exact(f,ID(),{displayTitle:null,originalTitle:'Lost in Space',aliases:[]}),'exact');
}

// A series: its tmdb_tv key is linked to the Film, so the title is shown and found. A link held before is taken up by the next commit.
{
 const f=fresh();
 await mutateFilm(f.env,{id:ID(70),expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'War and Peace',externalIds:[{scheme:'tmdb_tv',value:'70',trusted:true}],aliases:[]}});
 const out=await save(f,{'tmdb_tv:70':entry('Война и мир',['Мир и война'])});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerRows(f.file).map(row=>[row.source_key,row.identity_link,row.identity_state]),[['tmdb_tv:70',ID(70),'verified']]);
 assert.equal(await exact(f,ID(70),{displayTitle:'Война и мир',originalTitle:'War and Peace',aliases:['Мир и война']}),'exact');
}
console.log('film title any film: owner variants are film aliases, searchable and revocable; a series key is linked');
