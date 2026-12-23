// AIR-1035: the watched and rating filters of `film-search/1` on the real migration chain, offline scratch sqlite only: the predicate, complete traversal on every
// plan against a brute-force answer, refusal while Personal is not open, and no write.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';

const T='2026-12-05T00:00:00.000Z',HEX='a'.repeat(64);
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const inline=({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));};
// Every fifth Film has a rating (0.5 to 5), every seventh a watched fact, every eleventh an explicit «not watched».
const films=Array.from({length:120},(_,i)=>({id:'film:p'+String(i).padStart(3,'0'),title:i===119?null:'Ночь '+String(i).padStart(3,'0'),rating:i%5===0?(1+i/5%10)/2:null,watched:i%7===0?1:i%11===0?0:null}));
const file=migrated();
let script='';
for(const film of films){
 script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${lit(film.id)},1,NULL,'${T}');\n`;
 for(const statement of Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId:film.id,displayTitle:film.title,originalTitle:null,aliases:[]})))script+=inline(statement)+';\n';
 for(const [kind,value] of [['rating',film.rating],['watched',film.watched]])if(value!==null)script+=`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${lit(film.id)},'${kind}',${value},'${T}','owner','k','${HEX}',1,'${T}');\n`;
}
sql(file,script);
const seen=[];
const env={DB:d1Standin(file,{onQuery:text=>seen.push(text),onBatch:statements=>seen.push(...statements.map(item=>item.text))})};
const deps={authority:async()=>({state:'open',generation:1}),identity:async()=>({verdict:'absent',http:404}),displayTitles:async list=>({titles:new Map(list.map(id=>[id,{value:id,tier:'automatic',source:'tmdb'}])),resolverVersion:'stub'})};
const ask=async input=>Reader.filmSearchResponse(env,input,deps);
// The marker is not open yet: the facet is refused, never ignored.
const held=(await ask({watched:'true'})).body;
assert.deepEqual([held.items.length,held.unavailable[0].facet,held.unavailable[0].reason],[0,'watched','personal_unavailable']);
sql(file,"DELETE FROM personal_stage WHERE stage='A';\nINSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-05T00:00:00.000Z');");

const watched=f=>f.watched===1||f.rating!==null;
const CASES=[
 [{watched:'true'},watched],[{watched:'false'},f=>!watched(f)],
 [{rating_min:'4'},f=>f.rating>=4],[{rating_min:'3',rating_max:'3.5'},f=>f.rating>=3&&f.rating<=3.5],[{rating_max:'2.5'},f=>f.rating!==null&&f.rating<=2.5],
 [{watched:'true',rated:'false'},f=>watched(f)&&f.rating===null],[{rated:'true'},f=>f.rating!==null],
 [{watched:'true',q:'ночь 0'},f=>watched(f)&&!!f.title?.startsWith('Ночь 0')],
];
for(const [input,oracle] of CASES)for(const direction of ['asc','desc'])for(const limit of [3,25]){
 const named=films.filter(f=>f.title&&oracle(f)).map(f=>f.id),unnamed=films.filter(f=>!f.title&&oracle(f)).map(f=>f.id);
 const expected=direction==='desc'?[...named.reverse(),...unnamed]:[...named,...unnamed];
 const out=[];let cursor=null,requests=0;
 do{
  const {http,body}=await ask({...input,sort:'alphabetical',direction,limit,...(cursor?{cursor}:{})});
  assert.equal(http,200,JSON.stringify(body));out.push(...body.items.map(item=>item.filmId));cursor=body.next||null;
  assert.ok(++requests<200);
 }while(cursor);
 assert.deepEqual(out,expected,JSON.stringify([input,direction,limit]));
}
assert.equal((await ask({rating_min:'4.2'})).http,400);
assert.ok(seen.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'reads only');
console.log('film-search-personal: ok');
