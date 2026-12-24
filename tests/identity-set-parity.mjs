// AIR-1102: the set-wise identity capture against the statements it replaced (one `met` in one statement, film_redirect read whole and cut in JS): the same rows, the same verdicts and the same cap refusals,
// with redirect chains past the hop cap, cycles, competing claims outside the stored set and random worlds. The Watchlist and watched marks of a whole window against the per-id predicates they replaced.
// Offline scratch sqlite over the whole migration chain; nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {IDENTITY_MAX_REDIRECT_HOPS as HOPS,identityOfSet,identitySetCapture,identitySetSpecs} from '../src/film-aggregate-resolver.js';
import {readWatchedMarks,readWatchlistMarks,watchedFilmSql,watchlistFilmSql} from '../src/person-film-facts.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-identity-set-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const AT='2026-12-22T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const insert=(table,row,verb='INSERT OR IGNORE')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};

// ---- the replaced statements (AIR-997), verbatim but for the marker and the decision ledger, which did not change ----
const SET_CLAIM=a=>`${a}.film_id AS film,${a}.scheme AS scheme,${a}.value AS value,${a}.trusted AS trusted,${a}.conflicting AS conflicting`;
function replacedSpecs(stored,params,rowMax){
 const met='WITH RECURSIVE stored(id) AS ('+stored+'),'
  +'chain(cur,d) AS (SELECT id,0 FROM stored UNION SELECT r.to_film_id,c.d+1 FROM chain c CROSS JOIN film_redirect r ON r.from_id=c.cur WHERE c.d<='+HOPS+'),'
  +'met(film_id) AS MATERIALIZED (SELECT DISTINCT cur FROM chain)';
 const spec=body=>['SELECT * FROM ('+met+body+') LIMIT ?',[...params,rowMax+1],'many'];
 const [marker,,,decisions]=identitySetSpecs(stored,params,rowMax);
 return [
  marker,
  spec(' SELECT f.id AS film,m.runtime AS runtime FROM met CROSS JOIN film f ON f.id=met.film_id LEFT JOIN film_metadata m ON m.film_id=f.id'),
  spec(',up(id,d) AS (SELECT film_id,0 FROM met UNION SELECT r.from_id,u.d+1 FROM up u CROSS JOIN film_redirect r ON r.to_film_id=u.id WHERE u.d<'+HOPS+')'
   +' SELECT r.from_id AS source,r.to_film_id AS target FROM met CROSS JOIN film_redirect r ON r.from_id=met.film_id'
   +' UNION SELECT r.from_id,r.to_film_id FROM (SELECT DISTINCT id FROM up) a CROSS JOIN film_redirect r ON r.to_film_id=a.id'),
  spec(',own AS MATERIALIZED (SELECT DISTINCT '+SET_CLAIM('o')+' FROM met CROSS JOIN film_external_id e ON e.film_id=met.film_id CROSS JOIN film_external_id o ON o.scheme=e.scheme AND o.value=e.value)'
   +' SELECT * FROM own UNION SELECT '+SET_CLAIM('x')+' FROM (SELECT DISTINCT film FROM own WHERE film NOT IN (SELECT film_id FROM met)) rival CROSS JOIN film_external_id x ON x.film_id=rival.film'),
  decisions,
  spec(" SELECT e.seq,e.evidence_key,e.polarity,e.route,e.method,e.source_root,e.scope_evidence_key,e.supersedes_key,e.origin,l.value AS lid,t.value AS tmdb,e.source_scope FROM met"
   +" CROSS JOIN film_external_id l ON l.film_id=met.film_id AND l.scheme='letterboxd' CROSS JOIN film_external_id t ON t.film_id=met.film_id AND t.scheme='tmdb'"
   +" CROSS JOIN film_identity_evidence e ON e.subject_kind='letterboxd_lid' AND e.subject_value=l.value AND e.relation='same_work' AND e.object_kind='tmdb_movie' AND e.object_value=t.value"),
 ];
}
const STORED='SELECT DISTINCT s.id FROM (SELECT value AS id FROM json_each(?)) s';

let worlds=0;
function world(){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite'),sql=[];let n=0;
 migratedCopy(file);
 const w={
  file,ids:new Set(),
  film(id,claims=[],{runtime=null}={}){
   w.ids.add(id);
   sql.push(insert('film',{id,contract_version:1,updated_at:AT}),insert('canonical_revision',{kind:'film',id,revision:1,updated_at:AT}));
   for(const [scheme,value,trusted=1,conflicting=0] of claims)sql.push(insert('film_external_id',{film_id:id,scheme,value,trusted,conflicting}));
   if(runtime!==null)sql.push(insert('film_metadata',{film_id:id,schema_version:1,runtime,genres_json:'[]',payload_json:'{}',updated_at:AT}));
  },
  redirect(from,to){sql.push(insert('film_redirect',{from_id:from,to_film_id:to,at:AT}));},
  retire(film,movie){sql.push(insert('tmdb_retirement_decision',{request_id:'r'+(n++),film_id:film,kind:'retire',lid:'L1',movie_id:movie,tv_id:String(900000+n),evidence_json:'{}',confirmation_json:JSON.stringify({by:'owner',at:AT,source:'test'}),origin:'owner_request',payload_json:'{}',recorded_at:AT},'INSERT'));},
  evidence(film,lid,movie,polarity){const key=sha('e'+(n++));sql.push(insert('film_identity_evidence',{evidence_key:key,film_id:film,subject_kind:'letterboxd_lid',subject_value:lid,relation:'same_work',object_kind:'tmdb_movie',object_value:movie,polarity,route:'ratings_diary',method:polarity==='restricts'?'title_year_search':'page_check',source_root:sha('root'+key),observed_at:AT,origin:'live',request_id:'q'+key,recorded_at:AT},'INSERT'));},
  raw(text){sql.push(text);},
  close(){exec(file,["BEGIN;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",...sql,'COMMIT;'].join('\n'));return w;},
 };
 return w;
}
async function run(file,specs){
 const db=d1Standin(file,{compoundSelect:5,maxBinds:100,exprDepth:100});
 const answers=await db.batch(specs.map(([sql,params])=>db.prepare(sql).bind(...params)));
 return answers.map((answer,i)=>specs[i][2]==='one'?answer.results[0]:answer.results);
}
const plain=rows=>rows.map(row=>JSON.stringify(Object.values(row))).sort();
const seen=new Set();
async function parity(w,stored,label){
 const params=[JSON.stringify(stored)],rowMax=100000;
 const old=await run(w.file,replacedSpecs(STORED,params,rowMax));
 const now=identitySetCapture(await run(w.file,identitySetSpecs(STORED,params,rowMax)),rowMax);
 for(const [i,name] of [[1,'films'],[2,'redirects'],[3,'claims'],[4,'decisions'],[5,'ledger']])assert.deepEqual(plain(now[i]),plain(old[i]),label+' '+name);
 const before=identityOfSet(old,2),after=identityOfSet(now,2);
 for(const id of new Set([...stored,...w.ids])){const verdict=after(id);assert.deepEqual(verdict,before(id),label+' '+id);if(stored.includes(id))seen.add(verdict.reason||verdict.verdict);}
 // Cap behaviour: a list of exactly `cap` rows is whole, one row more refuses, as the LIMIT cap + 1 statements did. The redirect table is read whole, so it is capped by its own size.
 const table=(await d1Standin(w.file).prepare('SELECT COUNT(*) AS n FROM film_redirect').first()).n;
 const largest=Math.max(table,...old.slice(1).map(rows=>rows.length));
 for(const cap of new Set([largest,largest-1,...old.slice(1).flatMap(rows=>[rows.length,rows.length-1])])){
  if(cap<0)continue;
  const capture=identitySetCapture(await run(w.file,identitySetSpecs(STORED,params,cap)),cap);
  assert.equal(capture===null,largest>cap,label+' cap '+cap);
 }
}

// ---- 1. Chains up to and past the hop cap, a cycle, rivals outside the stored set (one redirected), retirements and vetoes ----
{
 const w=world(),tmdb=(value,...flags)=>['tmdb',value,...flags],lid=value=>['letterboxd',value];
 for(const length of [1,HOPS,HOPS+1,HOPS+3]){
  for(let i=0;i<=length;i++)w.film(`film:c${length}_${i}`,i===length?[tmdb(String(1000+length))]:[]);
  for(let i=0;i<length;i++)w.redirect(`film:c${length}_${i}`,`film:c${length}_${i+1}`);
 }
 w.film('film:x');w.film('film:y');w.redirect('film:x','film:y');w.redirect('film:y','film:x');
 w.film('film:own',[tmdb('5'),lid('AAA1')],{runtime:90});w.film('film:rival',[tmdb('5',0,1),lid('BBB2')]);w.film('film:rivalto',[lid('BBB2')]);w.redirect('film:rival','film:rivalto');
 w.film('film:ret',[tmdb('7')]);w.retire('film:ret','7');
 w.film('film:veto',[tmdb('9'),lid('CCC3')]);w.evidence('film:veto','CCC3','9','refutes');
 w.film('film:far',[tmdb('11')]);w.film('film:unrelated');w.redirect('film:unrelated','film:far');
 w.close();
 for(const stored of [['film:c1_0'],[`film:c${HOPS}_0`],[`film:c${HOPS+1}_0`],[`film:c${HOPS+3}_0`],[`film:c${HOPS+3}_${HOPS+3}`],['film:x'],['film:own'],['film:ret'],['film:veto'],['film:far'],['film:missing'],[...w.ids]])
  await parity(w,stored,'fixed '+stored.slice(0,3));
 assert.ok(['found','redirected','identity_fanout','redirect_cycle','competing_owner','identity_evidence_refuted'].every(reason=>seen.has(reason)),[...seen].join());
}

// ---- 2. Random worlds ----
{
 let seed=20261224;const rnd=n=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return Math.floor(seed/4294967296*n);};
 for(let round=0;round<4;round++){
  const w=world(),ids=Array.from({length:60},(_,i)=>'film:r'+i);
  for(const id of ids){
   const claims=[];
   if(rnd(3))claims.push(['tmdb',String(1+rnd(50)),rnd(8)?1:0,rnd(10)?0:1]);
   if(rnd(3)===0)claims.push(['letterboxd','L'+rnd(30),rnd(8)?1:0,0]);
   w.film(id,claims,{runtime:rnd(2)?80+rnd(60):null});
  }
  for(let i=0;i<35;i++){const from=rnd(60),to=rnd(60);if(from!==to)w.redirect(ids[from],ids[to]);}
  for(let i=0;i<4;i++)w.retire(ids[rnd(60)],String(1+rnd(50)));
  for(let i=0;i<40;i++)w.evidence(ids[rnd(60)],'L'+rnd(30),String(1+rnd(50)),['asserts','restricts','refutes'][rnd(3)]);
  w.close();
  for(let sample=0;sample<5;sample++)await parity(w,ids.filter(()=>rnd(sample+1)===0),'random '+round+'/'+sample);
 }
}

// ---- 3. The whole-window Watchlist and watched marks equal the per-Film predicates ----
{
 const w=world(),ids=Array.from({length:40},(_,i)=>'film:f'+i);
 for(const id of ids)w.film(id);
 ids.forEach((id,i)=>{
  if(i%3===0)w.raw(insert('watchlist_film',{film_id:id,updated_at:AT}));
  const fact=(kind,value)=>w.raw(insert('personal_fact',{film_id:id,kind,value,observed_at:AT,source:'owner',source_key:'k'+i+kind,observation_id:sha(id+kind),rev:1,updated_at:AT},'INSERT'));
  if(i%4===0)fact('watched',i%8===0?1:0);
  if(i%5===0)fact('rating',i%10===0?4:null);
 });
 w.close();
 const env={DB:d1Standin(w.file)},asked=[...ids.slice(0,30),'film:absent'],authority={watchlist:{ok:true},personal:{ok:true}};
 const expected=async predicate=>{const rows=(await env.DB.prepare('SELECT j.value AS id FROM json_each(?) j WHERE '+predicate('j.value')).bind(JSON.stringify(asked)).all()).results,set=new Set(rows.map(row=>row.id));return asked.map(id=>[id,set.has(id)]);};
 assert.deepEqual([...await readWatchlistMarks(env,asked,authority,{wholeSet:true})],await expected(watchlistFilmSql));
 assert.deepEqual([...await readWatchlistMarks(env,asked,authority)],await expected(watchlistFilmSql));
 assert.deepEqual([...await readWatchedMarks(env,asked,authority)],await expected(watchedFilmSql));
}
console.log('identity-set parity: ok');
