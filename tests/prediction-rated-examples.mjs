// AIR-1314: the rated examples of a prediction come from ONE read of the rating history and are the ones the four SQL selections returned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readExamples} from '../src/prediction-executor-sources.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rated-examples-')),file=path.join(dir,'db.sqlite');
const quote=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const run=(text,...args)=>{let i=0;sql(file,text.replace(/\?/g,()=>quote(args[i++])));};
const all=(text,...args)=>{let i=0;return sql(file,text.replace(/\?/g,()=>quote(args[i++])));};
sql(file,'CREATE TABLE film(id TEXT PRIMARY KEY NOT NULL,original_title TEXT);CREATE TABLE film_metadata(film_id TEXT PRIMARY KEY,year INTEGER,genres_json TEXT);CREATE TABLE personal_fact(film_id TEXT,kind TEXT,value REAL,updated_at TEXT NOT NULL,PRIMARY KEY(film_id,kind))');
const GENRES=['drama','comedy','thriller','horror','western'];
let seed=7;const next=n=>(seed=(seed*48271)%2147483647)%n;
for(let i=0;i<120;i+=1){
 const id='f'+i;run('INSERT INTO film VALUES (?,?)',id,'Title '+i);
 if(i%11)run('INSERT INTO film_metadata VALUES (?,?,?)',id,i%7?1900+i%5:null,i%13?JSON.stringify(GENRES.filter(()=>!next(3))):null);
 run('INSERT INTO personal_fact VALUES (?,?,?,?)',id,'rating',[1,2.5,3,3.25,3.5,4,4.5,5][next(8)],new Date(1700000000000+(i%9)*60000).toISOString());
}
// A value that is not an array counts as SQL counted it.
for(const [id,json] of [['f20','"drama"'],['f31','{"a":"comedy"}'],['f41','null']])run('UPDATE film_metadata SET genres_json=? WHERE film_id=?',json,id);
let reads=0;
const env={DB:d1Standin(file,{onQuery:text=>{if(String(text).includes('personal_fact'))reads+=1;}})};
const FROM="FROM personal_fact p JOIN film f ON f.id=p.film_id LEFT JOIN film_metadata m ON m.film_id=p.film_id WHERE p.kind='rating' AND p.value IS NOT NULL AND p.film_id<>?";
const SELECT='SELECT p.film_id,p.value AS rating,f.original_title AS title,m.year';
const shape=row=>({title:row.title,year:row.year,rating:Number(row.rating)});
for(const target of ['f1','f2','f11','f13','f50','f77','f119']){
 const seriesIds=[target,'f8','f7','f3','f21','f14','f22','f42','f27'];
 const series=all(SELECT+' '+FROM+' AND p.film_id IN (SELECT value FROM json_each(?)) ORDER BY m.year',target,JSON.stringify(seriesIds));
 const seen=new Set(series.map(row=>row.film_id)),similar=[];
 for(const bucket of ['p.value>=4','p.value=3.5','p.value<=3'])similar.push(...all(SELECT+',(SELECT COUNT(*) FROM json_each(m.genres_json) g WHERE g.value IN (SELECT value FROM json_each((SELECT genres_json FROM film_metadata WHERE film_id=?)))) AS overlap '+FROM+' AND '+bucket+' ORDER BY overlap DESC,p.updated_at DESC LIMIT ?',target,target,4).filter(row=>!seen.has(row.film_id)&&Number(row.overlap)>0));
 reads=0;
 assert.deepEqual(await readExamples(env,target,seriesIds),{series:series.map(shape),similar:similar.map(shape)},target);
 assert.equal(reads,1,'one read of the rating history per Film');
}
fs.rmSync(dir,{recursive:true,force:true});
console.log('prediction-rated-examples: ok');
