// AIR-1326 (ADR 0337): `film_admit` on /mcp/site through the built Worker on the real migration chain: preview, confirmation, run, refusals, outcomes, retries, lost replies, budgets, concurrency.
// Offline scratch sqlite; TMDB is answered here. No network or production.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,AUD,ADMIN_AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {admitTmdbMany,ownerProofDigest,TMDB_OWNER_PROOF_KIND} from '../src/film-admission-unified.js';
import {FILM_ADMIT_ITEM_QUERIES,FILM_ADMIT_QUERY_BUDGET} from '../src/film-owner-admit.js';

const T='2026-12-01T00:00:00.000Z';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
 +"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+T+"';";
const film=(id,tmdb,year)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,${year},'[]','{}','${T}');`;
const claim=(id,scheme,value,trusted=1,conflicting=0)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','${scheme}','${value}',${trusted},${conflicting});`;
const world=({admission=true}={})=>{
 const file=migrated();
 exec(file,(admission?OPEN:OPEN.split('UPDATE letterboxd_admission_authority')[0])+STAGE_A_OPEN_SQL+film('a','10',2000)+film('r','20',2001)+film('d','30',2002)+film('u','40',2003)
  +"UPDATE film SET original_title=NULL WHERE id='film:a';"
  +claim('d','tmdb_dead','31')+"UPDATE film_external_id SET trusted=0 WHERE film_id='film:u';"
  +"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,origin,recorded_at) VALUES ('x','film:r','remove','mcp','"+T+"');"
  +"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_50','50','movie','tmdb:50',1,'superseded','{}');");
 return file;
};

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt(),adminJwt=await probe.token();
const movies=new Map(),asked=[];
const movie=(id,over={})=>({id:Number(id),title:'Movie '+id,original_title:'Movie '+id,overview:'A story.',runtime:100,release_date:'1999-05-01',adult:false,genres:[{id:18,name:'драма'}],...over});
const realFetch=globalThis.fetch;
let onRead=null;
globalThis.fetch=async(input,init)=>{
 const url=String(input?.url??input);
 if(!url.startsWith('https://api.themoviedb.org/'))return realFetch(input,init);
 const id=/\/3\/movie\/(\d+)/.exec(url)?.[1];asked.push(id);
 await onRead?.(id);
 const answer=movies.get(id)??404;
 return typeof answer==='number'?new Response('{}',{status:answer}):Response.json(answer);
};
const file=world();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_REQUEST_INTERVAL_MS:0,TMDB_API_READ_ACCESS_TOKEN:'t'};
const count=table=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const dump=()=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);
const tool=async(name,args)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const {result}=await response.json();
 return {error:result.isError===true,data:result.structuredContent??null,text:result.content?.[0]?.text};
};
const good=result=>{assert.equal(result.error,false,JSON.stringify(result.data??result.text));return result.data;};
let keys=0;
const nextKey=()=>'filmadmit-'+String(++keys).padStart(10,'0');
const preview=async ids=>good(await tool('admin_preview',{action:'film_admit',admitTmdbIds:ids}));
const confirm=async ids=>good(await tool('admin_execute',{action:'film_admit',step:'confirm',idempotencyKey:nextKey(),admitTmdbIds:ids})).confirmation;
const go=confirmation=>tool('admin_execute',{action:'film_admit',step:'run',confirmation});
const outcomes=report=>Object.fromEntries(report.items.map(item=>[item.tmdbId,item.outcome+(item.reason?':'+item.reason:'')+(item.removed?':removed':'')]));
const claimOf=tmdb=>sql(file,`SELECT film_id,provenance_json FROM film_external_id WHERE scheme='tmdb' AND value='${tmdb}'`)[0];

movies.set('100',movie('100'));movies.set('101',503);movies.set('103',movie('103',{adult:true}));movies.set('104',movie('104',{genres:[{id:99,name:'документальный'}]}));
movies.set('105',movie('105',{genres:[{id:10402,name:'музыка'}],title:'Band: Live at Wembley',original_title:'Band: Live at Wembley',overview:'The concert.'}));

// Only the owner reaches the action.
{
 const before=dump();
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':adminJwt},body:'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"admin_preview","arguments":{"action":"film_admit","admitTmdbIds":["100"]}}}'}),env,{waitUntil(){}});
 assert.ok(response.status>=400,'another audience is refused');
 assert.equal(dump(),before);
}

const manifest=['100','100','101','102','103','104','105','10','20','31','40','50','450202','tv:5','0'];
// Preview writes nothing, shows what stands and what TMDB answers.
const before=dump();
const seen=await preview(manifest);
assert.deepEqual([seen.admission,seen.requested,seen.items.length],['open',manifest.length,manifest.length-1]);
assert.deepEqual(Object.fromEntries(seen.items.map(item=>[item.tmdbId,item.status+(item.reason?':'+item.reason:'')+(item.removed?':removed':'')])),{'100':'new','101':'unavailable:source_unavailable','102':'refused:not_a_movie','103':'refused:policy_excluded','104':'refused:policy_excluded','105':'refused:policy_excluded','10':'existing','20':'existing:removed','31':'refused:tmdb_retired','40':'refused:identity_conflict','50':'refused:film_excluded','450202':'refused:policy_excluded','tv:5':'refused:not_a_movie_id','0':'refused:not_a_movie_id'});
assert.deepEqual([seen.items[0].title,seen.items[0].year],['Movie 100',1999]);
const readsBeforeConfirm=asked.length;
const confirmation=await confirm(manifest);
assert.deepEqual([dump()===before,asked.length,Date.parse(confirmation.expiresAt)-Date.parse(confirmation.confirmedAt)],[true,readsBeforeConfirm,3600000],'preview and confirm write nothing; confirm reads no TMDB');
// A changed confirmation is refused.
assert.equal((await go({...confirmation,expiresAt:'2099-01-01T00:00:00.000Z'})).error,true);

const films=count('film');
const first=good(await go(confirmation));
assert.deepEqual(outcomes(first),{'100':'admitted','101':'temporary:source_unavailable','102':'refused:not_a_movie','103':'refused:policy_excluded','104':'refused:policy_excluded','105':'refused:policy_excluded','10':'already_exists','20':'already_exists:removed','31':'refused:tmdb_retired','40':'refused:identity_conflict','50':'refused:film_excluded','450202':'refused:policy_excluded','tv:5':'refused:not_a_movie_id','0':'refused:not_a_movie_id'});
assert.deepEqual([first.state,first.remaining,!!first.next,count('film')],['partial',1,true,films+1]);
assert.deepEqual(first.readback.films.sort(),[['10','film:a'],['100','film:tmdb:100'],['20','film:r']]);
const provenance=JSON.parse(claimOf('100').provenance_json);
assert.deepEqual([provenance.source,provenance.adr,provenance.proofKind,provenance.commandKey],['owner_manual','0337','owner_manual',confirmation.idempotencyKey]);
assert.match(provenance.documentDigest,/^[0-9a-f]{64}$/);
assert.equal(sql(file,"SELECT state FROM canonical_write_receipt WHERE operation_key='admission:tmdb:100'")[0].state,'applied');
// An existing Film is untouched (even a blank title), a removed one stays removed, and no other domain is written.
assert.equal(sql(file,"SELECT original_title FROM film WHERE id='film:a'")[0].original_title,null);
assert.deepEqual([count('film_catalog_removal_decision'),count('discovery_admission'),count('collection_import'),count('collection_recommendation'),count('film_rated_admission')],[1,1,0,0,0]);

// The same confirmation continues: refused ids are not read again, the failed one is retried and the admitted one still reads as admitted.
movies.set('101',movie('101'));
const reads=asked.length;
const second=good(await go(confirmation));
assert.deepEqual([outcomes(second)['100'],outcomes(second)['101'],second.remaining,second.state,asked.slice(reads)],['admitted','admitted',0,'finished',['101']]);
const settled=dump();
const replay=good(await go(confirmation));
assert.deepEqual([replay.replayed,outcomes(replay)['101'],asked.length,dump()===settled],[true,'admitted',reads+1,true]);
// A new command over the same ids creates nothing.
const again=good(await go(await confirm(['100','101','10'])));
assert.deepEqual(outcomes(again),{'100':'already_exists','101':'already_exists','10':'already_exists'});
assert.deepEqual([dump()===settled,asked.length],[true,reads+1]);

// A lost reply (no execution mark, no progress saved) is answered from the claims and writes nothing.
{
 movies.set('200',movie('200'));
 const lost=await confirm(['200']),put=env.BUCKET.put.bind(env.BUCKET);
 env.BUCKET.put=async()=>{throw new Error('lost');};
 try{assert.equal(outcomes(good(await go(lost)))['200'],'admitted');}finally{env.BUCKET.put=put;}
 const after=dump();
 assert.equal(outcomes(good(await go(lost)))['200'],'admitted');
 assert.equal(dump(),after);
}
// Another source admits between the preview and the run, and while the movie is being read.
{
 movies.set('300',movie('300'));movies.set('301',movie('301'));
 const racing=await confirm(['300','301']);
 exec(file,film('other','300',2000));
 onRead=async id=>{if(id==='301'){onRead=null;exec(file,film('late','301',2000));}};
 const report=good(await go(racing));
 assert.deepEqual([outcomes(report),report.items.map(item=>item.filmId)],[{'300':'already_exists','301':'already_exists'},['film:other','film:late']]);
 assert.equal(count("film WHERE id LIKE 'film:tmdb:30%'"),0);
}
// Two runs of one confirmation overlap: the one that finds the Film already admitted by the command still answers `admitted`, and so does the stored answer.
{
 movies.set('310',movie('310'));
 const twice=await confirm(['310']);
 let inner;
 onRead=async()=>{onRead=null;inner=good(await go(twice));};
 const outer=good(await go(twice));
 assert.deepEqual([outcomes(inner)['310'],outcomes(outer)['310'],outcomes(good(await go(twice)))['310']],['admitted','admitted','admitted']);
}
// The expiry passes inside the bulk admission: nothing is written and the run says why.
{
 movies.set('320',movie('320'));
 const expiring=await confirm(['320']),prepare=env.DB.prepare,RealDate=Date;
 onRead=async()=>{onRead=null;env.DB.prepare=function(...args){const later=RealDate.now()+61*60000;globalThis.Date=class extends RealDate{constructor(...given){super(...(given.length?given:[later]));}static now(){return later;}};env.DB.prepare=prepare;return prepare.apply(this,args);};};
 let report;
 try{report=good(await go(expiring));}finally{globalThis.Date=RealDate;env.DB.prepare=prepare;}
 assert.deepEqual([outcomes(report)['320'],report.stopped,count("film WHERE id='film:tmdb:320'")],['not_processed','confirmation_expired',0]);
}
// A legal 2000-id preview with the longest titles stays under the MCP answer cap.
{
 const ids=Array.from({length:2000},(_,at)=>String(900000000000+at));
 for(const id of ids)movies.set(id,{...movie(id),original_title:'映'.repeat(200),title:'映'.repeat(200)});
 const large=await preview(ids);
 assert.equal(large.items.length,2000);
 for(const id of ids)movies.delete(id);
}
// The bulk admission itself never writes on an existing Film for this source (a blank title stays blank), and refuses an altered proof.
{
 const facts={tmdb:'10',commandKey:'k',manifestDigest:'a'.repeat(64),documentDigest:'b'.repeat(64),title:'Filled'};
 const proof={...facts,kind:TMDB_OWNER_PROOF_KIND,source:'owner_manual',canonicalIdentity:'tmdb:10',proofDigest:await ownerProofDigest(facts)};
 const done=await admitTmdbMany(env,[{tmdb:'10',proof},{tmdb:'10',proof:{...proof,title:'Other'}}]);
 assert.deepEqual([done.results[0].outcome,done.results[1].outcome,done.results[1].reason],['present','refused','proof_digest_mismatch']);
 assert.equal(sql(file,"SELECT original_title FROM film WHERE id='film:a'")[0].original_title,null);
}
// The query budget ends a run and the next one continues; nothing starts after the expiry.
{
 const ids=Array.from({length:12},(_,at)=>String(400+at));
 for(const id of ids)movies.set(id,movie(id));
 env.FILM_ADMIT_QUERY_BUDGET=FILM_ADMIT_ITEM_QUERIES*5;
 const parts=await confirm(ids);
 const part=good(await go(parts));
 assert.deepEqual([part.totals,part.remaining,part.stopped],[{admitted:5,not_processed:7},7,'call_budget']);
 const more=good(await go(parts));
 assert.deepEqual([more.totals,more.stopped],[{admitted:10,not_processed:2},'call_budget']);
 const RealDate=Date,later=RealDate.now()+61*60000,state=dump();
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[later]));}static now(){return later;}};
 let refused;
 try{refused=await go(parts);}finally{globalThis.Date=RealDate;}
 assert.deepEqual([refused.error,refused.data.error,dump()===state],[true,'confirmation_expired',true]);
 delete env.FILM_ADMIT_QUERY_BUDGET;
}
// The measured cost of one admitted Film stays under half its weight.
{
 const ids=Array.from({length:10},(_,at)=>String(500+at));
 for(const id of ids)movies.set(id,movie(id));
 const measured=await confirm(ids),spent=()=>env.DB.calls.queries+env.DB.calls.statements,from=spent();
 assert.equal(good(await go(measured)).totals.admitted,10);
 const perFilm=(spent()-from)/ids.length;
 console.log(JSON.stringify({measured:'queries_per_owner_admitted_film',perFilm}));
 assert.ok(perFilm*2<=FILM_ADMIT_ITEM_QUERIES,'queries per film '+perFilm);
 assert.ok(FILM_ADMIT_QUERY_BUDGET<=7500);
}
// A closed admission marker writes nothing.
{
 const closed=world({admission:false}),on={...env,DB:d1Standin(closed),BUCKET:new MemoryBucket()},open=env.DB,bucket=env.BUCKET;
 env.DB=on.DB;env.BUCKET=on.BUCKET;
 try{
  movies.set('600',movie('600'));
  assert.equal((await preview(['600'])).admission,'closed');
  const report=good(await go(await confirm(['600'])));
  assert.deepEqual([outcomes(report),report.stopped,Number(sql(closed,"SELECT COUNT(*) AS n FROM film_external_id WHERE value='600'")[0].n)],[{'600':'not_processed'},'letterboxd_admission_closed',0]);
 }finally{env.DB=open;env.BUCKET=bucket;}
}
globalThis.fetch=realFetch;
console.log('film-admit-mcp: ok');
