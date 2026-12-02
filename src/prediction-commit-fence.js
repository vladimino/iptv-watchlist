// AIR-712 S3 (ADR 0229 decision 8). Dormant proof builder: turns one S2c coverage result into the structured proof that `saveProven` (src/prediction-d1.js) validates and turns into
// CHECK-fenced SQL itself. The builder never produces SQL and never reads or writes anything. It is not imported by the Worker or the runner, and nothing supplies a proof yet (S4).
//
// It REFUSES, with a typed reason and no proof, everything that is not a complete, qualified S2b/S2c result: an unqualified write, a key outside the authorized set, a unique holder written under another
// key, a first write over a holder, a missing or malformed list (a missing list is never an empty one), a seed set that is not the authorized set, an index root without its record, a candidate
// that is not settled on another Film, or a token whose recomputed authorized set differs from the one S2b reported. The identity capture of S2b is shared by a batch, so every set below is scoped to
// THIS Film (its pairs, the Films its claims and the request meet, the movies it claims) and unrelated rows of the batch never enter the proof.
//
// The writer re-derives every relation it depends on (the authorized set from the Film's claim rows and the ledger, the seed set, the index roots and the records they reach, the candidates and their
// settlement) from the evidence in the proof, so a truncated list is refused there as well; this builder is the shared construction path and carries the whole evidence, never a subset.
//
// A proof is evidence for one write and goes stale with it: after a first fingerprint the Film has a holder, so the next prediction needs a fresh read and a fresh proof.

import {FACT_KEY,LINKS_KEY,RECORD_PREFIX,candidatePair,settledElsewhere} from './film-aggregate.js';

export {LINKS_KEY,RECORD_PREFIX};

function refuse(reason){return {ok:false,reason,key:null,proof:null};}
const SPELLING=/^(?:tmdb_[1-9][0-9]{0,11}|[A-Za-z0-9_-]{1,80})$/;
const text=value=>typeof value==='string'&&value.length>0;
const bit=value=>value===1||value===true?1:value===0||value===false?0:null;
const pairText=(scheme,value)=>scheme+'\t'+value;
function pairOf(spelling){
 if(!text(spelling)||!SPELLING.test(spelling))return null;
 return spelling.startsWith('tmdb_')?['tmdb',spelling.slice(5)]:['letterboxd',spelling];
}
function seedOf(spelling){const pair=pairOf(spelling);return pair?pair[0]+':'+pair[1]:null;}
function sameSet(left,right){
 if(left.length!==right.length)return false;
 const a=[...left].sort(),b=[...right].sort();
 return a.every((value,index)=>value===b[index]);
}
// A movie id is retired while a 'retire' decision of it is named by no restore (the resolver's rule).
function activeRetired(rows){
 const superseded=new Set(rows.filter(row=>row.supersedes!=null).map(row=>row.supersedes));
 return new Set(rows.filter(row=>row.kind==='retire'&&!superseded.has(row.seq)).map(row=>String(row.movie)));
}
function rows(value){return Array.isArray(value)?value:null;}

export function buildPredictionCommitProof(item,key){
 // ---- the S2c qualification, re-checked rather than trusted ----
 if(!item||item.commit!==false||(item.write!=='first_write'&&item.write!=='unique_holder'))return refuse('not_qualified');
 const covered=item.read==='complete'&&item.basis==='coverage_complete'&&item.readReason==null;
 const absent=item.read==='incomplete'&&item.basis==='d6a'&&item.readReason==='seeds_absent';
 if(!covered&&!absent)return refuse('not_qualified');
 const token=item.token,identity=token?.identity;
 if(!identity||!text(item.filmId)||identity.survivor!==item.filmId)return refuse('identity_unproven');
 const film=item.filmId;
 const authorized=rows(identity.authorized);
 if(!authorized||!authorized.length||authorized.some(spelling=>!pairOf(spelling))||new Set(authorized).size!==authorized.length)return refuse('identity_unproven');
 if(!text(key)||!authorized.includes(key))return refuse('key_not_authorized');
 if(!Number.isInteger(identity.profileGeneration))return refuse('identity_unproven');
 const claims=rows(identity.claims),owned=rows(identity.owned),revisions=rows(identity.revisions),redirects=rows(identity.redirects),decisions=rows(identity.retirements),presentFilms=rows(identity.films),bags=rows(identity.facts);
 if(!claims||!owned||!revisions||!redirects||!decisions||!presentFilms||!bags)return refuse('identity_unproven');
 if(redirects.some(row=>!row||row.from===film))return refuse('identity_unproven');
 const request=pairOf(item.queueId);
 if(!request)return refuse('identity_unproven');

 // ---- the Film's own claims and the pairs it depends on ----
 const own=owned.filter(row=>row&&row.film===film);
 if(own.some(row=>!text(row.scheme)||!text(row.value)||bit(row.trusted)==null||bit(row.conflicting)==null))return refuse('claim_unproven');
 const ownPairs=own.map(row=>pairText(row.scheme,row.value));
 const wanted=new Set([...ownPairs,pairText(request[0],request[1]),...authorized.map(spelling=>{const pair=pairOf(spelling);return pairText(pair[0],pair[1]);})]);
 const slice=claims.filter(row=>row&&wanted.has(pairText(row.scheme,row.value)));
 if(slice.some(row=>!text(row.film)||!text(row.scheme)||!text(row.value)||bit(row.trusted)==null||bit(row.conflicting)==null))return refuse('claim_unproven');
 const keyPair=pairOf(key);
 const keyRow=slice.find(row=>row.scheme===keyPair[0]&&row.value===keyPair[1]&&row.film===film);
 if(!keyRow||bit(keyRow.trusted)!==1||bit(keyRow.conflicting)!==0)return refuse('claim_unproven');

 // ---- the Films on the way: the Film, every Film its claim rows name, and the redirect chain between them ----
 const reach=new Set([film,...slice.map(row=>row.film)]);
 for(let round=0;round<8;round++){
  const before=reach.size;
  for(const row of redirects)if(reach.has(row.from)||reach.has(row.to)){reach.add(row.from);reach.add(row.to);}
  if(reach.size===before)break;
 }
 const ids=[...reach].sort();
 if(ids.length>64||ids.some(id=>!text(id)||!id.startsWith('film:')))return refuse('identity_unproven');
 const present=ids.filter(id=>presentFilms.includes(id));
 if(!present.includes(film))return refuse('identity_unproven');
 const revisionRows=revisions.filter(row=>row&&ids.includes(row.film));
 if(revisionRows.some(row=>!Number.isInteger(row.revision)))return refuse('revision_unproven');
 const redirectRows=redirects.filter(row=>ids.includes(row.from));

 // ---- the retirement and restore ledger of every claimed movie, including the retired ones S2b removed from the authorized set ----
 const movies=new Set(own.filter(row=>row.scheme==='tmdb').map(row=>row.value));
 if(request[0]==='tmdb')movies.add(request[1]);
 for(const spelling of authorized)if(spelling.startsWith('tmdb_'))movies.add(spelling.slice(5));
 const ledger=decisions.filter(row=>row&&movies.has(String(row.movie)));
 if(ledger.some(row=>!Number.isInteger(row.seq)||!text(row.kind)||!text(row.movie)||(row.supersedes!=null&&!Number.isInteger(row.supersedes))))return refuse('identity_unproven');
 const retired=activeRetired(ledger);
 // S2b's authorized set must be exactly what the rows say: trusted, non-conflicting letterboxd and tmdb claims of the Film, the retired movies out.
 const recomputed=own.filter(row=>(row.scheme==='letterboxd'||row.scheme==='tmdb')&&bit(row.trusted)===1&&bit(row.conflicting)===0&&!(row.scheme==='tmdb'&&retired.has(row.value))).map(row=>row.scheme==='tmdb'?'tmdb_'+row.value:row.value);
 if(!sameSet(recomputed,authorized))return refuse('identity_unproven');

 // ---- the facts of every authorized spelling, one complete bag each ----
 if(bags.length!==authorized.length||bags.some(bag=>!bag||!authorized.includes(bag.spelling)))return refuse('identity_unproven');
 if(new Set(bags.map(bag=>bag.spelling)).size!==bags.length)return refuse('identity_unproven');
 const facts={pointer:[],fingerprint:[],lineage:[]};
 for(const bag of bags){
  for(const kind of ['pointer','fingerprint','lineage']){
   const list=rows(bag[kind]);
   if(!list)return refuse('identity_unproven');
   for(const row of list){
    if(!row||!text(row.r2Key)||!text(row.contentSha256)||!(row.stamp==null||text(row.stamp))||!Array.isArray(row.attrs))return refuse('identity_unproven');
    // A pointer whose body was not verified against its hash is not holder evidence.
    if(kind==='pointer'){
     if(row.bodyVerified!==true)return refuse('holder_unverified');
     facts.pointer.push([bag.spelling,row.r2Key,row.contentSha256,row.stamp??null,1,row.attrs]);
    }else facts[kind].push([bag.spelling,row.r2Key,row.contentSha256,row.stamp??null,row.attrs]);
   }
  }
 }
 const holders=new Set([...facts.pointer,...facts.fingerprint,...facts.lineage].map(row=>row[0]));
 if(item.write==='first_write'&&holders.size)return refuse('holder_present');
 if(item.write==='unique_holder'&&!(holders.size===1&&holders.has(key)))return refuse('key_not_holder');

 // ---- coverage: the marker, the seed set and its relation to the authorized set, the index roots and their records, the candidates and their settlement ----
 if(!token||token.mode!=='d1'||token.cutover!=='open'||!Number.isInteger(token.generation)||!text(token.linkEtag))return refuse('coverage_unproven');
 const seedPresent=rows(token.seedPresent),seedAbsent=rows(token.seedAbsent);
 if(!seedPresent||!seedAbsent)return refuse('coverage_unproven');
 const expected=authorized.map(seedOf);
 if(!sameSet([...seedPresent,...seedAbsent],expected)||new Set([...seedPresent,...seedAbsent]).size!==expected.length)return refuse('coverage_unproven');
 if(covered&&(seedAbsent.length||!seedPresent.length))return refuse('coverage_unproven');
 if(absent&&(seedPresent.length||!sameSet(seedAbsent,expected)))return refuse('coverage_unproven');
 const roots=token.seedRoots&&typeof token.seedRoots==='object'&&!Array.isArray(token.seedRoots)?token.seedRoots:null;
 if(!roots||!sameSet(Object.keys(roots),seedPresent)||Object.values(roots).some(root=>!text(root)||!FACT_KEY.test(root)))return refuse('coverage_unproven');
 const records=rows(token.records);
 if(!records||records.some(record=>!record||!text(record.key)||!FACT_KEY.test(record.key)||!text(record.etag)||!(record.hop===null||(text(record.hop)&&FACT_KEY.test(record.hop)))||!Array.isArray(record.aliases)||record.aliases.some(alias=>!text(alias)))||new Set(records.map(record=>record.key)).size!==records.length)return refuse('coverage_unproven');
 // The records are exactly the closure of the roots over their hop edges: a dropped hop record or an unrelated one is refused.
 const reached=new Set(Object.values(roots));
 for(const root of [...reached]){
  const record=records.find(candidate=>candidate.key===root);
  if(!record)return refuse('coverage_unproven');
  if(record.hop!==null)reached.add(record.hop);
 }
 if(!sameSet([...reached],records.map(record=>record.key)))return refuse('coverage_unproven');
 // The candidates are exactly the index aliases that point at a reached record, minus the Film's own seeds.
 const aliasSet=new Set(records.flatMap(record=>record.aliases));
 const fromRecords=[...aliasSet].filter(alias=>!expected.includes(alias));
 const candidates=rows(token.candidates),settlementPairs=rows(token.pairs);
 if(!candidates||!settlementPairs)return refuse('coverage_unproven');
 if(!sameSet(candidates,fromRecords))return refuse('coverage_unproven');
 const derived=[...new Set(candidates.map(candidatePair).map(pair=>pair?JSON.stringify(pair):null))];
 if(derived.includes(null))return refuse('coverage_unproven');
 if(!sameSet(derived,settlementPairs.map(pair=>JSON.stringify(pair))))return refuse('coverage_unproven');
 if(settlementPairs.some(pair=>!Array.isArray(pair)||pair.length!==2||!text(pair[0])||!text(pair[1])))return refuse('coverage_unproven');
 let settlement=null;
 if(settlementPairs.length){
  const raw=token.settlement;
  if(!raw||!rows(raw.claims)||!rows(raw.retired))return refuse('coverage_unproven');
  const shaped=raw.claims.map(claim=>claim&&text(claim.film)&&text(claim.scheme)&&text(claim.value)&&[bit(claim.trusted),bit(claim.conflicting),bit(claim.redirected),bit(claim.present)].every(flag=>flag!=null)?[claim.film,claim.scheme,claim.value,bit(claim.trusted),bit(claim.conflicting),bit(claim.redirected),bit(claim.present)]:null);
  if(shaped.includes(null)||raw.retired.some(movie=>!text(movie)))return refuse('coverage_unproven');
  const normalized={claims:raw.claims.map(claim=>({film:claim.film,scheme:claim.scheme,value:claim.value,trusted:bit(claim.trusted)===1,conflicting:bit(claim.conflicting)===1,redirected:bit(claim.redirected)===1,present:bit(claim.present)===1})),retired:raw.retired.map(String)};
  // Every candidate must still belong to another Film by one trusted, non-conflicting claim: the S2c rule, applied again to what is bound.
  for(const alias of candidates){
   const pair=candidatePair(alias);
   if(!settledElsewhere(pair,normalized,film))return refuse('coverage_unproven');
  }
  settlement={claims:shaped,retired:[...new Set(normalized.retired)].sort()};
 }

 const proof={
  version:1,key,request:item.queueId,survivor:film,write:item.write,
  authorized:[...authorized].sort(),
  facts,
  films:{ids,present,revisions:revisionRows.map(row=>[row.film,row.revision]).sort((a,b)=>a[0]<b[0]?-1:1),redirects:redirectRows.map(row=>[row.from,row.to]).sort((a,b)=>a[0]<b[0]?-1:1)},
  claims:{
   pairs:[...wanted].map(entry=>entry.split('\t')).sort((a,b)=>pairText(...a)<pairText(...b)?-1:1),
   rows:slice.map(row=>[row.film,row.scheme,row.value,bit(row.trusted),bit(row.conflicting)]),
   owned:own.map(row=>[row.scheme,row.value,bit(row.trusted),bit(row.conflicting)]),
  },
  decisions:{movies:[...movies].sort(),rows:ledger.map(row=>[row.seq,row.kind,String(row.movie),row.supersedes??null])},
  state:{profileGeneration:identity.profileGeneration},
  ratings:{
   generation:token.generation,linkEtag:token.linkEtag,basis:item.basis,
   seeds:{present:[...seedPresent].sort(),absent:[...seedAbsent].sort(),roots:Object.entries(roots).sort((a,b)=>a[0]<b[0]?-1:1)},
   records:records.map(record=>[record.key,record.etag,record.hop,[...record.aliases].sort()]).sort((a,b)=>a[0]<b[0]?-1:1),
   candidates:[...candidates].sort(),pairs:settlementPairs,settlement,
  },
 };
 return {ok:true,reason:null,key,proof};
}
