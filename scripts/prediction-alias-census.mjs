// AIR-712: bounded read-only census of the decision-relevant Film population for ADR 0229 (Proposed): how many eligible Films hold prediction facts under one,
// two or no spelling, and how many have authorized link seeds absent from the ratings link index. Offline operator: nothing here runs in the Worker.
//
//   node scripts/prediction-alias-census.mjs --output <abs file outside the repository> --database <uuid> --script-sha256 <hex> [--max-statements N]
//
// Safety. Every statement must be on the EXACT allowlist (own constants plus the statements of the two accepted readers it calls, listed by SHA-256 of their text) and is one
// SELECT; the transport accepts exactly one successful result with a results array and explicit zero-write accounting, never retries, times out each request and stops before
// the next request when a statement, row, byte or time budget is exhausted. The target database and this script's digest are pinned by the caller. Output is aggregate counts,
// per-count coverage and basis tokens, never a film id, SQL parameter or credential; the output path is validated before the first read. Running it against production is a
// separately approved action (Read GO): this module grants none. Credential variable names: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN, D1_BACKFILL_DATABASE_ID.
//
// What it does NOT prove, and says so: raw storage rows are counted exactly; identity classes are what the trusted claims show (raw claims-known, not the accepted G1 resolver's
// survivor semantics); ratings evidence is the link index only (seeds present/absent, reverse candidates, alias-level settlement); fact records are not read, so no count is
// labelled verified-complete absence. Body content, currentness and repeated model work are unknown.
import {mkdir,open,realpath,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import * as PredictionD1 from '../src/prediction-d1.js';

export const CENSUS_SCHEMA='prediction-alias-census@2';
export const DEFAULT_BUDGET={statements:300,rows:400000,bytes:96*1024*1024,wallMs:180000,requestMs:20000,page:300,chunk:1000};
const LINKS_KEY='letterboxd/facts/links.json';
const LINK_PARTS=40,LINK_PART_BYTES=60000,LINK_ENTRIES=50000;
const sha256=text=>createHash('sha256').update(text).digest('hex');

export class CensusError extends Error{constructor(message,exitCode=1){super(message);this.name='CensusError';this.exitCode=exitCode;}}

const OWN={
 ratingsMarker:"SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1",
 catalog:"SELECT film_id FROM discovery_admission WHERE state='current' AND media_kind='movie' AND film_id>? ORDER BY film_id LIMIT ?",
 watchlist:"SELECT lid AS film_id FROM watchlist_member WHERE snapshot_id=(SELECT snapshot_id FROM watchlist_current WHERE id=1) AND lid>? ORDER BY lid LIMIT ?",
 pointers:"SELECT film_id,content_sha256 FROM prediction_pointer WHERE film_id>? ORDER BY film_id LIMIT ?",
 fingerprints:"SELECT film_id FROM prediction_fingerprint WHERE film_id>? ORDER BY film_id LIMIT ?",
 lineage:"SELECT film_id FROM prediction_lineage WHERE film_id>? GROUP BY film_id ORDER BY film_id LIMIT ?",
 claimsByValue:"SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE (scheme='tmdb' AND value IN (SELECT value FROM json_each(?))) OR (scheme='letterboxd' AND value IN (SELECT value FROM json_each(?)))",
 claimsByFilm:"SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','letterboxd') AND film_id IN (SELECT value FROM json_each(?))",
 redirects:"SELECT from_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))",
 retired:"SELECT r.movie_id AS movie_id FROM tmdb_retirement_decision r WHERE r.kind='retire' AND r.movie_id IN (SELECT value FROM json_each(?)) AND r.seq NOT IN (SELECT s.supersedes_seq FROM tmdb_retirement_decision s WHERE s.supersedes_seq IS NOT NULL)",
 linkDocument:'WITH g AS (SELECT key,COUNT(*) AS parts,COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes,COUNT(DISTINCT etag) AS etags,MIN(etag) AS etag FROM ratings_document WHERE key IN (SELECT value FROM json_each(?)) GROUP BY key) SELECT g.key AS key,g.parts AS parts,g.bytes AS bytes,g.etags AS etags,g.etag AS etag,d.part AS part,d.body AS body FROM g LEFT JOIN ratings_document d ON d.key=g.key AND g.parts<=? AND g.bytes<=? AND g.etags=1 ORDER BY g.key,d.part',
};
// The accepted readers this operator calls (FilmPersonAuthority.readAuthority, PredictionD1.openQueue): their statements, by hash of text. A test records the real set.
export const PRIMITIVE_STATEMENT_HASHES=new Set(["fd917d75162f7f7fa11a147b4b387b8b49ad7763bb06b036ab2dade1bb05615f","cc12da22955d51f83cdfaebbcf01eaacddf4b48c9b5aec6f8faf972bfa59f18d","901a90de4d7218b775759fcfba1a9aa07b083b85e47dac95823d1b46ab86fc13","8b5dac52c16261069a54f29e9e6e5ea44c4b7538403f8902b908abaed3913033","bb1a31e2eaa81221cc109d47007dcc75315920d03f61d86b29fc2b49be7f756b","325cac5ce5793152dc97645f8974dd1ad1a676b268d6636716c7d75b2a089c46"]);
const ALLOWED=new Map([...Object.values(OWN).map(sql=>[sha256(sql),sql]),...[...PRIMITIVE_STATEMENT_HASHES].map(hash=>[hash,null])]);
export const ALLOWLIST_DIGEST=sha256([...ALLOWED.keys()].sort().join('\n'));

export function restQuery({accountId,apiToken,databaseId,fetchImpl=fetch,timeoutMs=DEFAULT_BUDGET.requestMs}){
 const url='https://api.cloudflare.com/client/v4/accounts/'+accountId+'/d1/database/'+databaseId+'/query';
 return async(sql,params=[])=>{
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
  let response,body;
  try{
   response=await fetchImpl(url,{method:'POST',headers:{Authorization:'Bearer '+apiToken,'Content-Type':'application/json'},body:JSON.stringify({sql,params}),signal:controller.signal});
   body=await response.json().catch(()=>null);
  }catch{throw new CensusError('D1 request failed or timed out',3);}finally{clearTimeout(timer);}
  if(!response.ok||body?.success!==true||!Array.isArray(body.result)||body.result.length!==1)throw new CensusError('D1 answered other than exactly one successful result (HTTP '+response.status+')',3);
  const result=body.result[0],meta=result?.meta;
  if(result?.success===false||!Array.isArray(result?.results)||meta?.changed_db!==false||meta?.rows_written!==0||!Number.isFinite(meta?.rows_read))throw new CensusError('A D1 result was invalid or did not prove zero writes; stopped',3);
  return {rows:result.results,rowsRead:meta.rows_read};
 };
}

// Meters and fences every statement. `query(sql,params)` returns {rows,rowsRead?} or rows.
function guardedBinding(query,budget,clock){
 const halt={error:null},fail=(m,c)=>{halt.error=new CensusError(m,c);throw halt.error;};
 const stats={statements:0,rowsReturned:0,rowsRead:0,bytes:0,peakRows:0,peakBytes:0};
 const started=clock();
 const select=async(sql,params=[])=>{
  const hash=sha256(sql);
  if(!ALLOWED.has(hash)||!/^\s*(SELECT|WITH)\b/i.test(sql)||/;\s*\S/.test(sql))fail('A statement is not on the allowlist; stopped',2);
  if(stats.statements>=budget.statements||stats.rowsReturned>=budget.rows||stats.bytes>=budget.bytes||clock()-started>budget.wallMs)fail('The approved budget is exhausted; stopped before the next request',3);
  stats.statements++;
  let answer;
  try{answer=await query(sql,params);}catch(error){if(error instanceof CensusError)fail(error.message,error.exitCode);throw error;}
  const rows=Array.isArray(answer)?answer:answer.rows;
  if(!Array.isArray(rows))throw new CensusError('A D1 answer had no rows array',3);
  const bytes=Buffer.byteLength(JSON.stringify(rows));
  stats.rowsReturned+=rows.length;stats.bytes+=bytes;stats.peakRows=Math.max(stats.peakRows,rows.length);stats.peakBytes=Math.max(stats.peakBytes,bytes);
  stats.rowsRead+=Array.isArray(answer)?rows.length:answer.rowsRead??rows.length;
  return rows;
 };
 const refuse=()=>fail('A write was attempted through the read-only binding',2);
 const bound=(sql,params)=>({async first(){return (await select(sql,params))[0]??null;},async all(){return {results:await select(sql,params)};},run:refuse});
 const binding={prepare(sql){return {...bound(sql,[]),bind(...params){return bound(sql,params);}};},async batch(statements){const out=[];for(const statement of statements){if(typeof statement?.all!=='function')fail('A batch member is not a read',2);out.push(await statement.all());}return out;}};
 return {binding,select,stats,halt};
}

const lines=value=>JSON.stringify(value);
function chunked(list,size){const out=[];for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));return out;}

export async function runCensus(options){
 const halt={error:null};
 try{return await census(options,halt);}catch(error){throw halt.error??error;}
}
async function census({query,databaseId=null,budget={},now=()=>new Date(),clock=()=>Date.now(),scriptSha256=null},halt){
 const limits={...DEFAULT_BUDGET,...budget},startedAt=clock();
 const guarded=guardedBinding(query,limits,clock),{binding,select,stats}=guarded;
 Object.defineProperty(halt,'error',{get:()=>guarded.halt.error,set:()=>{},configurable:true});
 const env={DB:binding};
 const markers=async()=>{
  const filmPerson=await FilmPersonAuthority.readAuthority(env);
  const prediction=(await PredictionD1.openQueue(env));
  const ratings=(await select(OWN.ratingsMarker))[0]??null;
  return {filmPerson:{state:filmPerson?.state,generation:filmPerson?.generation},prediction:{mode:prediction?.mode,generation:prediction?.generation,queueGeneration:prediction?.queueGeneration},ratings,queueDoc:prediction?.queue??null};
 };
 const before=await markers();
 if(before.prediction.mode!=='d1')throw new CensusError('The prediction domain is not d1; nothing was written',3);
 if(before.filmPerson.state!=='open')throw new CensusError('The Film/Person authority is not open; nothing was written',3);
 if(before.ratings?.mode!=='d1'||before.ratings?.cutover!=='open')throw new CensusError('The ratings domain is not d1 and open; nothing was written',3);
 const pages=async(sql,column,extra=[])=>{
  const rows=[];let after='';
  for(;;){
   const page=await select(sql,[after,limits.page]);
   rows.push(...page);
   if(page.length<limits.page)return rows;
   const last=page[page.length-1][column];
   if(typeof last!=='string'||last<=after)throw new CensusError('A keyset page made no progress; stopped',3);
   after=last;
  }
 };
 const catalog=(await pages(OWN.catalog,'film_id')).map(r=>r.film_id);
 const watchlist=(await pages(OWN.watchlist,'film_id')).map(r=>r.film_id);
 const pointers=await pages(OWN.pointers,'film_id');
 const fingerprints=(await pages(OWN.fingerprints,'film_id')).map(r=>r.film_id);
 const lineage=(await pages(OWN.lineage,'film_id')).map(r=>r.film_id);
 const queueDoc=before.queueDoc&&typeof before.queueDoc==='object'?before.queueDoc:null;
 const queueRead=!!queueDoc;
 const pending=new Set([...(queueDoc?.pending||[]),...(queueDoc?.hotPending||[]),...(queueDoc?.coldPending||[])].map(String));
 const retryKeys=new Set(Object.keys(queueDoc?.retries||{}));
 const holders=new Map();
 const mark=(id,kind)=>{if(!holders.has(id))holders.set(id,new Set());holders.get(id).add(kind);};
 pointers.forEach(r=>mark(r.film_id,'pointer'));fingerprints.forEach(id=>mark(id,'fingerprint'));lineage.forEach(id=>mark(id,'lineage'));
 const source=new Map();const tag=(id,name)=>{if(!source.has(id))source.set(id,new Set());source.get(id).add(name);};
 catalog.forEach(id=>tag(id,'catalog'));watchlist.forEach(id=>tag(id,'watchlist'));holders.forEach((_,id)=>tag(id,'holder'));pending.forEach(id=>tag(id,'pending'));retryKeys.forEach(id=>tag(id,'retry'));
 const keys=[...source.keys()];

 // Raw claims: trusted/conflicting rows per typed key, owners, redirect sources, retired movies.
 const typed=id=>{const m=/^tmdb_([1-9]\d{0,11})$/.exec(id);if(m)return {scheme:'tmdb',value:m[1]};return /^[A-Za-z0-9_-]{1,80}$/.test(id)&&!id.startsWith('tmdb_')?{scheme:'letterboxd',value:id}:null;};
 const claimsRead=async(tmdbValues,lidValues)=>{
  const rows=[];const size=limits.chunk,n=Math.max(tmdbValues.length,lidValues.length);
  for(let at=0;at<n;at+=size)rows.push(...await select(OWN.claimsByValue,[lines(tmdbValues.slice(at,at+size)),lines(lidValues.slice(at,at+size))]));
  return rows;
 };
 const isOwn=r=>Number(r.trusted)===1&&Number(r.conflicting)===0;
 const tm=[...new Set(keys.map(typed).filter(t=>t?.scheme==='tmdb').map(t=>t.value))],ld=[...new Set(keys.map(typed).filter(t=>t?.scheme==='letterboxd').map(t=>t.value))];
 const byValue=new Map();for(const r of await claimsRead(tm,ld)){const k=r.scheme+':'+r.value;if(!byValue.has(k))byValue.set(k,[]);byValue.get(k).push(r);}
 const ownerOf=new Map(),keyClass=new Map();
 for(const id of keys){
  const t=typed(id);if(!t){keyClass.set(id,'untyped');continue;}
  const rows=byValue.get(t.scheme+':'+t.value)||[],owner=rows.find(isOwn)?.film_id??null;
  if(!rows.length)keyClass.set(id,'no_claim');else if(rows.some(r=>!(isOwn(r)&&r.film_id===owner)))keyClass.set(id,'conflicting_claim');else{ownerOf.set(id,owner);}
 }
 const owners=[...new Set(ownerOf.values())],ownClaims=new Map(),redirected=new Set();
 for(const part of chunked(owners,limits.chunk)){
  for(const r of await select(OWN.redirects,[lines(part)]))redirected.add(r.from_id);
  for(const r of await select(OWN.claimsByFilm,[lines(part)])){if(!ownClaims.has(r.film_id))ownClaims.set(r.film_id,[]);ownClaims.get(r.film_id).push(r);}
 }
 const films=new Map();
 const movieIds=new Set();
 for(const owner of owners){
  const rows=ownClaims.get(owner)||[],tmdbIds=rows.filter(r=>r.scheme==='tmdb'&&isOwn(r)).map(r=>String(r.value)),lids=rows.filter(r=>r.scheme==='letterboxd'&&isOwn(r)).map(r=>String(r.value));
  const bad=rows.some(r=>!isOwn(r)),multiLid=lids.length>1,multiTmdb=tmdbIds.length>1;
  films.set(owner,{owner,tmdbIds,lids,bad,multiLid,multiTmdb,redirected:redirected.has(owner),keys:new Set()});
  tmdbIds.forEach(n=>movieIds.add(n));
 }
 const retiredMovies=new Set();
 for(const part of chunked([...movieIds],limits.chunk))for(const r of await select(OWN.retired,[lines(part)]))retiredMovies.add(String(r.movie_id));
 for(const [id,owner] of ownerOf)films.get(owner).keys.add(id);

 // The ratings link index: one bounded read of the owned document, walked once.
 const link={state:'unreadable',entries:null,etag:null};
 let reverse=null;
 try{
  const rows=await select(OWN.linkDocument,[lines([LINKS_KEY]),LINK_PARTS,LINK_PARTS*LINK_PART_BYTES]);
  const head=rows[0];
  if(!head)link.state='absent';
  else if(Number(head.parts)>LINK_PARTS||Number(head.bytes)>LINK_PARTS*LINK_PART_BYTES)link.state='over_cap';
  else if(Number(head.etags)!==1)link.state='mixed';
  else{
   const text=rows.map(r=>r.body).join('');
   if(rows.length!==Number(head.parts)||sha256(text)!==head.etag)link.state='malformed';
   else{
    const index=JSON.parse(text);
    if(!index||typeof index!=='object'||Array.isArray(index))link.state='malformed';
    else if(Object.keys(index).length>LINK_ENTRIES)link.state='over_cap';
    else{link.state='ok';link.entries=Object.keys(index).length;link.etag=head.etag;reverse=new Map();for(const [alias,key] of Object.entries(index)){if(!reverse.has(key))reverse.set(key,[]);reverse.get(key).push(alias);}link.index=index;}
   }
  }
 }catch(error){if(error instanceof CensusError)throw error;link.state='malformed';}

 // Candidate settlement at alias level: a candidate alias is settled elsewhere only by another Film's trusted claim.
 const candidateStorage=a=>a.startsWith('letterboxd:')?a.slice(11):a.startsWith('tmdb:')?'tmdb_'+a.slice(5):null;
 const seedsOf=film=>[...film.lids.map(l=>'letterboxd:'+l),...film.tmdbIds.map(n=>'tmdb:'+n)];
 const candidatesOf=new Map();
 if(link.state==='ok'){
  for(const film of films.values()){
   const seeds=seedsOf(film),roots=new Set(seeds.map(s=>link.index[s]).filter(k=>typeof k==='string'));
   const set=new Set(seeds),found=[];
   for(const root of roots)for(const alias of reverse.get(root)||[])if(!set.has(alias))found.push(alias);
   candidatesOf.set(film.owner,[...new Set(found)]);
  }
  const wantedTm=new Set(),wantedLd=new Set();
  for(const list of candidatesOf.values())for(const a of list){const s=candidateStorage(a);if(s?.startsWith('tmdb_'))wantedTm.add(s.slice(5));else if(s)wantedLd.add(s);}
  const known=new Set([...byValue.keys()]);
  const needTm=[...wantedTm].filter(v=>!known.has('tmdb:'+v)),needLd=[...wantedLd].filter(v=>!known.has('letterboxd:'+v));
  for(const r of await claimsRead(needTm,needLd)){const k=r.scheme+':'+r.value;if(!byValue.has(k))byValue.set(k,[]);byValue.get(k).push(r);}
 }
 const settledElsewhere=(alias,owner)=>{
  const s=candidateStorage(alias);if(!s)return false;
  const t=typed(s);if(!t)return false;
  const rows=byValue.get(t.scheme+':'+t.value)||[],o=rows.find(isOwn)?.film_id??null;
  return o!==null&&o!==owner&&!rows.some(r=>!(isOwn(r)&&r.film_id===o));
 };

 const after=await markers();
 const moved=JSON.stringify([before.filmPerson,before.prediction,before.ratings])!==JSON.stringify([after.filmPerson,after.prediction,after.ratings])||after.filmPerson.state!=='open';
 if(moved)throw new CensusError('An authority marker moved during the read; the cut is inconclusive and nothing was written',3);

 // Aggregate.
 const counts={
  keys:{total:keys.length,bySource:{},untyped:0,noClaim:0,conflictingClaim:0},
  films:{total:films.size,multipleLids:0,multipleTmdb:0,withUntrustedClaim:0,redirectSource:0,retiredMovie:0,authorizedSpellings:{one:0,two:0,more:0}},
  holders:{keysWithAnyFact:holders.size,pointer:pointers.length,fingerprintOnlyKeys:0,lineageOnlyKeys:0,filmsByHolderSpellings:{none:0,one:0,several:0},filmsWithSecondPointer:0,secondPointerSameBodyHash:0,secondPointerDifferentBodyHash:0,secondPointerBodyHashMissing:0,retryKeysOnly:0},
  seeds:{filmsAllSeedsPresent:0,filmsSomeSeedAbsent:0,filmsNoSeedPresent:0,filmsWithUnresolvedCandidates:0,filmsWithOnlySettledCandidates:0,filmsWithNoCandidates:0},
  cross:{noHolder:{allSeedsPresent:0,someSeedAbsent:0,noSeedPresent:0},oneHolder:{allSeedsPresent:0,someSeedAbsent:0,noSeedPresent:0},severalHolders:{allSeedsPresent:0,someSeedAbsent:0,noSeedPresent:0}},
  queue:{pendingKeys:pending.size,pendingFilmsWithHolderUnderOtherSpelling:0,retryFilmsOnOtherSpelling:0},
  singleHolderWithQueuedOtherSpelling:0,
 };
 for(const id of keys){for(const name of source.get(id))counts.keys.bySource[name]=(counts.keys.bySource[name]||0)+1;const c=keyClass.get(id);if(c==='untyped')counts.keys.untyped++;else if(c==='no_claim')counts.keys.noClaim++;else if(c==='conflicting_claim')counts.keys.conflictingClaim++;}
 for(const id of holders.keys()){const kinds=holders.get(id);if(kinds.size===1&&kinds.has('fingerprint'))counts.holders.fingerprintOnlyKeys++;if(kinds.size===1&&kinds.has('lineage'))counts.holders.lineageOnlyKeys++;}
 for(const id of retryKeys)if(!holders.has(id)&&!pending.has(id))counts.holders.retryKeysOnly++;
 const pointerBy=new Map(pointers.map(r=>[r.film_id,r.content_sha256]));
 for(const film of films.values()){
  const spellings=[...film.lids,...film.tmdbIds.map(n=>'tmdb_'+n)];
  if(film.multiLid)counts.films.multipleLids++;if(film.multiTmdb)counts.films.multipleTmdb++;if(film.bad)counts.films.withUntrustedClaim++;if(film.redirected)counts.films.redirectSource++;
  if(film.tmdbIds.some(n=>retiredMovies.has(n)))counts.films.retiredMovie++;
  counts.films.authorizedSpellings[spellings.length<=1?'one':spellings.length===2?'two':'more']++;
  const held=spellings.filter(s=>holders.has(s)),pointerHeld=spellings.filter(s=>pointerBy.has(s));
  counts.holders.filmsByHolderSpellings[held.length===0?'none':held.length===1?'one':'several']++;
  if(pointerHeld.length>1){
   counts.holders.filmsWithSecondPointer++;
   const hashes=pointerHeld.map(s=>pointerBy.get(s));
   if(hashes.some(h=>!h))counts.holders.secondPointerBodyHashMissing++;else if(new Set(hashes).size===1)counts.holders.secondPointerSameBodyHash++;else counts.holders.secondPointerDifferentBodyHash++;
  }
  if(held.length===1&&spellings.some(s=>s!==held[0]&&pending.has(s)))counts.singleHolderWithQueuedOtherSpelling++;
  if(held.length>=1&&spellings.some(s=>!holders.has(s)&&pending.has(s)))counts.queue.pendingFilmsWithHolderUnderOtherSpelling++;
  if(spellings.some(s=>retryKeys.has(s))&&held.length>=1&&spellings.some(s=>retryKeys.has(s)&&!holders.has(s)))counts.queue.retryFilmsOnOtherSpelling++;
  if(link.state==='ok'){
   const seeds=seedsOf(film),present=seeds.filter(s=>typeof link.index[s]==='string').length;
   const cls=seeds.length===0||present===0?'noSeedPresent':present===seeds.length?'allSeedsPresent':'someSeedAbsent';
   counts.seeds[cls==='allSeedsPresent'?'filmsAllSeedsPresent':cls==='someSeedAbsent'?'filmsSomeSeedAbsent':'filmsNoSeedPresent']++;
   const cand=(candidatesOf.get(film.owner)||[]),unresolved=cand.filter(a=>!settledElsewhere(a,film.owner));
   if(!cand.length)counts.seeds.filmsWithNoCandidates++;else if(unresolved.length)counts.seeds.filmsWithUnresolvedCandidates++;else counts.seeds.filmsWithOnlySettledCandidates++;
   counts.cross[held.length===0?'noHolder':held.length===1?'oneHolder':'severalHolders'][cls]++;
  }
 }
 const completeness={
  rawRows:'complete (keyset pages, pinned markers)',
  identity:'claims-known only: trusted claims, rival claims, redirect source and retirement ledger as rows; NOT the accepted G1 resolver (survivor semantics, a retired movie claim is counted, not removed)',
  population:'catalog (discovery_admission current movies) + current Watchlist members + keys holding facts + queue pending and retry keys; Films outside these sources are not counted',
  linkIndex:link.state==='ok'?'read once and walked once; fact records are NOT read, redirect hops are not followed, so no count is verified-complete absence':'not read ('+link.state+'): every seed and candidate count is unknown',
  queue:queueRead?'read through the accepted loader':'unreadable or empty: queue counts unknown',
  currentness:'unknown',bodyContent:'unknown (stored hash equality is not equivalent lineage or a verified body)',recordedDuplicateWork:'unknown (needs run receipts over a retrospective window)',
 };
 return {
  schema:CENSUS_SCHEMA,readAt:now().toISOString(),database:{id:databaseId},script:{sha256:scriptSha256,allowlist:ALLOWLIST_DIGEST},
  basis:{markers:{filmPerson:before.filmPerson,prediction:before.prediction,ratings:before.ratings},link:{state:link.state,entries:link.entries,etag:link.etag},queue:{read:queueRead,digest:queueDoc?sha256(JSON.stringify(queueDoc)):null,generation:before.prediction.queueGeneration},
   digests:{pointers:sha256(JSON.stringify(pointers)),fingerprints:sha256(JSON.stringify(fingerprints)),lineage:sha256(JSON.stringify(lineage)),catalog:sha256(JSON.stringify(catalog)),watchlist:sha256(JSON.stringify(watchlist))}},
  counts,completeness,cost:{...stats,budget:limits,elapsedMs:clock()-startedAt},
 };
}

async function validateOutput(target){
 if(!path.isAbsolute(target))throw new CensusError('--output must be an absolute path',2);
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
 const dir=path.dirname(path.resolve(target));
 await mkdir(dir,{recursive:true,mode:0o700});
 const realDir=await realpath(dir),realRoot=await realpath(root);
 if(realDir===realRoot||realDir.startsWith(realRoot+path.sep))throw new CensusError('--output must be outside the repository',2);
 const file=path.join(realDir,path.basename(target));
 try{await lstat(file);throw new CensusError('--output already exists (or is a link); it is never overwritten',2);}catch(error){if(error instanceof CensusError)throw error;if(error.code!=='ENOENT')throw error;}
 return file;
}
export async function writeCensus(document,file){
 const text=JSON.stringify(document)+'\n';
 let handle;
 try{handle=await open(file,'wx',0o600);}catch(error){if(error.code==='EEXIST')throw new CensusError('--output already exists; it is never overwritten',2);throw error;}
 try{await handle.writeFile(text);}finally{await handle.close();}
 return {file,sha256:sha256(text),bytes:Buffer.byteLength(text)};
}
const arg=(argv,name)=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:null;};
export async function main(argv=process.argv.slice(2),{env=process.env,fetchImpl=fetch,now}={}){
 try{
  const output=arg(argv,'--output'),database=arg(argv,'--database'),expect=arg(argv,'--script-sha256');
  if(!output||!database||!expect)throw new CensusError('Usage: prediction-alias-census.mjs --output <abs file outside the repository> --database <uuid> --script-sha256 <hex>',2);
  const accountId=String(env.D1_BACKFILL_ACCOUNT_ID||'').trim(),apiToken=String(env.D1_BACKFILL_API_TOKEN||'').trim(),databaseId=String(env.D1_BACKFILL_DATABASE_ID||'').trim();
  if(!/^[0-9a-f]{32}$/.test(accountId)||!apiToken||!/^[0-9a-f-]{36}$/.test(databaseId))throw new CensusError('D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN and D1_BACKFILL_DATABASE_ID are required in the environment',2);
  if(database!==databaseId)throw new CensusError('--database does not match the environment target; stopped',2);
  const self=sha256(readFileSync(fileURLToPath(import.meta.url),'utf8'));
  if(self!==expect)throw new CensusError('--script-sha256 does not match this script; stopped',2);
  const file=await validateOutput(output);
  const document=await runCensus({query:restQuery({accountId,apiToken,databaseId,fetchImpl}),databaseId,scriptSha256:self,...(now?{now}:{})});
  const written=await writeCensus(document,file);
  console.log(JSON.stringify({schema:document.schema,counts:document.counts,cost:document.cost,readAt:document.readAt,sha256:written.sha256,bytes:written.bytes}));
  return document;
 }catch(error){
  if(error instanceof CensusError){console.error(error.message);process.exitCode=error.exitCode;return null;}
  console.error('The census failed unexpectedly; nothing was written');process.exitCode=1;return null;
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
