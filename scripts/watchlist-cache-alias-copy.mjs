#!/usr/bin/env node
// Owner-only one-time operator: copies the reviewed Watchlist search titles that only the frozen D1 `metadata_cache` holds, and that matched a stored
// EPG showing, into canonical `film_alias` through the fenced Film writer (mutateFilm). DORMANT: nothing imports it at runtime; merging authorizes no run.
//
//   (no flags)                    dry run: reads only, prints the plan and its digest.
//   --apply --confirm <digest>    writes the rows of exactly that plan, one fenced batch per Film. Stops at the first failure; a rerun finishes the rest.
//
// The list is a reviewed literal (census of 2026-12-27), never derived at run time: the cache also holds comma-split fragments of real titles that match
// unrelated showings. Idempotent: a title a Film already has (kinds the EPG scan reads, compared normalized) is not written again.
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {mutateFilm} from '../src/canonical-mutations.js';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from './published-epg-production.mjs';

export const PROVENANCE=Object.freeze({source:'letterboxd',via:'metadata_cache',reason:'matched_epg_showing',census:'2026-12-27'});
export const MANIFEST=Object.freeze([
 ['1OyS','Розмальована вуаль'],['1Qu4','Зрадник'],['1UFA','Пограбування'],['1Ys6','Кэндимен'],['1cke','Неймовірні пригоди Адель Блан-Сек'],
 ['23PY','Мрія Кассандри'],['275g','Операція Валькірія'],['28dg','Заборонене царство'],['29BI','Синій оксамит'],['3Jsa','Тіло'],['5ylc','Темні таємниці'],
 ['F1Nk','Граф Монте-Крісто'],['G0NA','Абигейл'],['bAL4','Мег'],['bAL4','Мегалодон'],['bkc8','Паломництво'],['blCw','Эксперимент Belko'],['fsJW','Поневолені'],
 ['gGJI','Три секунди'],['gKFA','Лігво монстра'],['sFY2','Девица'],['tXF0','Три мушкетери: д’Артаньян'],
]);
const norm=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const rows=async(db,sql,params)=>(await db.prepare(sql).bind(...params).all()).results??[];

// -> {writes:[{lid,filmId,value,contractVersion,revision}], skipped:[{lid,value,reason}], digest}
export async function planCopy(env,manifest=MANIFEST){
 const db=env.DB,writes=[],skipped=[];
 for(const [lid,value] of manifest){
  const skip=reason=>skipped.push({lid,value,reason});
  const owners=await rows(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[lid]);
  if(owners.length!==1||Number(owners[0].trusted)!==1||Number(owners[0].conflicting)!==0){skip('identity_not_proven');continue;}
  const filmId=owners[0].film_id;
  if((await rows(db,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[filmId])).length){skip('redirected');continue;}
  const film=(await rows(db,'SELECT contract_version,original_title FROM film WHERE id=?',[filmId]))[0];
  if(!film){skip('no_film');continue;}
  const held=await rows(db,"SELECT value FROM film_alias WHERE film_id=? AND kind IN ('title','alternative_ru','merged_title') UNION ALL SELECT value FROM film_localization_source WHERE film_id=?",[filmId,filmId]);
  if([film.original_title,...held.map(row=>row.value)].some(other=>norm(other)===norm(value))){skip('already_held');continue;}
  const cached=(await rows(db,'SELECT payload_json FROM metadata_cache WHERE cache_key=?',[lid]))[0];
  if(!cached||!(JSON.parse(cached.payload_json).aliases||[]).includes(value)){skip('not_in_cache');continue;}
  const revision=Number((await rows(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))[0]?.revision??0);
  writes.push({lid,filmId,value,contractVersion:Number(film.contract_version),revision});
 }
 const digest=createHash('sha256').update(JSON.stringify(writes.map(item=>[item.filmId,item.value]))).digest('hex');
 return {writes,skipped,digest};
}

export async function applyCopy(env,{confirm,at=new Date().toISOString(),manifest=MANIFEST}){
 const plan=await planCopy(env,manifest);
 if(confirm!==plan.digest)throw Object.assign(new Error('confirm does not match the current plan'),{code:'plan_changed'});
 const films=new Map();
 for(const item of plan.writes){if(!films.has(item.filmId))films.set(item.filmId,[]);films.get(item.filmId).push(item);}
 let aliases=0;
 for(const [id,items] of films){
  await mutateFilm(env,{id,expectedRevision:items[0].revision,at,requireExisting:true,film:{contractVersion:items[0].contractVersion,aliases:items.map(item=>({kind:'title',value:item.value,provenance:PROVENANCE}))}});
  aliases+=items.length;
 }
 return {films:films.size,aliases,skipped:plan.skipped};
}

async function main(argv){
 const apply=argv.includes('--apply'),confirm=argv[argv.indexOf('--confirm')+1];
 const {env,stats}=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:PRODUCTION_ACCOUNT_ID,apiToken:process.env.D1_BACKFILL_API_TOKEN,databaseId:PRODUCTION_DATABASE_ID,budget:{requests:1000}});
 const out=apply?await applyCopy(env,{confirm}):await planCopy(env);
 console.log(JSON.stringify({mode:apply?'apply':'dry_run',...out,provider:{rowsRead:stats.providerRowsRead,rowsWritten:stats.providerRowsWritten}},null,1));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error(error.code||'',error.message);process.exit(1);});
