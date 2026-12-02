// AIR-712 S3 (ADR 0229 decision 8). Dormant commit fence: turns one S2c coverage result into the predicates that travel in the SAME D1 batch as the
// fingerprint or prediction write of that Film (src/prediction-d1.js reads `env[COMMIT_PROOF]` = {key, statements}).
// Not imported by the Worker or the runner, and nothing supplies a proof yet (S4 integrates and activates). It reads nothing and writes nothing: it only builds statements.
//
// Every statement is `UPDATE prediction_domain_cas SET ok=(<predicate>) WHERE id=1`. The table's CHECK (ok = 1) turns a false predicate into a rollback of the whole batch, and the
// predicate is evaluated against the facts as they are at commit, which a read before the write cannot give. Bound proof values come from the S2b/S2c token and are compared as SETS
// (row count equal AND every bound row present), so no ordering of a JSON aggregate is relied on.
//   positive: the key is a trusted non-conflicting claim of the surviving Film, the Film exists, is no redirect source, its revision, its claim rows and the
//             retirement decisions of its movies are exactly the proof's;
//   negative: no other authorized spelling of the Film holds a pointer, a fingerprint or a lineage row;
//   coverage: the ratings marker (mode, cutover, generation), the link document etag, every fact-record etag the proof read (or its absence), and the settlement the proof claimed
//             (claim rows with redirect/presence, and the active-retired movies of the candidate pairs) still hold.
// A result that is not a qualified write, a key outside the authorized set, a unique holder written under another key, or a token that lacks a bound value is REFUSED with a typed
// reason and no statement. A read-time proof is not a commit permit: this fence is what makes it one, and S4 decides when a missing proof is itself refused.

import {LINKS_KEY,RECORD_PREFIX} from './film-aggregate.js';

export const COMMIT_PROOF=Symbol.for('iptv.prediction.commitProof');
const SCHEMES=['letterboxd','tmdb'];
const FENCE='UPDATE prediction_domain_cas SET ok=';

function refuse(reason){return {ok:false,reason,key:null,statements:[]};}
function pairOf(key){
 if(typeof key!=='string'||!key)return null;
 if(key.startsWith('tmdb_')){const value=key.slice(5);return /^[1-9][0-9]*$/.test(value)?['tmdb',value]:null;}
 return /^[A-Za-z0-9_-]+$/.test(key)?['letterboxd',key]:null;
}
const pairText=pair=>pair[0]+'\t'+pair[1];
const flag=value=>value===1||value===true?1:value===0||value===false?0:null;
function activeRetired(rows){
 const superseded=new Set(rows.filter(row=>row.supersedes!=null).map(row=>row.supersedes));
 return [...new Set(rows.filter(row=>row.kind==='retire'&&!superseded.has(row.seq)).map(row=>String(row.movie)))].sort();
}
function statement(predicate,params){return [FENCE+'('+predicate+') WHERE id=1',params];}

// Set equality of a keyed table slice with the bound rows: the slice has exactly N rows and every bound row is one of them.
const CLAIMS_EQUAL="(SELECT COUNT(*) FROM json_each(?) j INNER JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]'))=?"
 +" AND (SELECT COUNT(*) FROM json_each(?) b INNER JOIN film_external_id e ON e.scheme=json_extract(b.value,'$[1]') AND e.value=json_extract(b.value,'$[2]') AND e.film_id=json_extract(b.value,'$[0]') AND e.trusted=json_extract(b.value,'$[3]') AND e.conflicting=json_extract(b.value,'$[4]'))=?";
const OWNED_EQUAL="(SELECT COUNT(*) FROM film_external_id WHERE film_id=? AND scheme IN ('letterboxd','tmdb'))=?"
 +" AND (SELECT COUNT(*) FROM json_each(?) b INNER JOIN film_external_id e ON e.film_id=? AND e.scheme=json_extract(b.value,'$[1]') AND e.value=json_extract(b.value,'$[2]') AND e.trusted=json_extract(b.value,'$[3]') AND e.conflicting=json_extract(b.value,'$[4]'))=?";
const SETTLEMENT_EQUAL="(SELECT COUNT(*) FROM json_each(?) j INNER JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]'))=?"
 +" AND (SELECT COUNT(*) FROM json_each(?) b INNER JOIN film_external_id e ON e.scheme=json_extract(b.value,'$[1]') AND e.value=json_extract(b.value,'$[2]') AND e.film_id=json_extract(b.value,'$[0]') AND e.trusted=json_extract(b.value,'$[3]') AND e.conflicting=json_extract(b.value,'$[4]')"
 +" AND (SELECT COUNT(*) FROM film_redirect r WHERE r.from_id=e.film_id)>0=json_extract(b.value,'$[5]') AND (SELECT COUNT(*) FROM film f WHERE f.id=e.film_id)>0=json_extract(b.value,'$[6]'))=?";
const RETIRED_ACTIVE="SELECT COUNT(DISTINCT d.movie_id) FROM tmdb_retirement_decision d WHERE d.kind='retire' AND d.movie_id IN (SELECT value FROM json_each(?))"
 +" AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=d.seq)";
const DECISIONS_EQUAL="(SELECT COUNT(*) FROM tmdb_retirement_decision WHERE movie_id IN (SELECT value FROM json_each(?)))=?"
 +" AND (SELECT COUNT(*) FROM json_each(?) b INNER JOIN tmdb_retirement_decision d ON d.seq=json_extract(b.value,'$[0]') AND d.kind=json_extract(b.value,'$[1]') AND d.movie_id=json_extract(b.value,'$[2]') AND d.supersedes_seq IS json_extract(b.value,'$[3]'))=?";

/**
 * item: one element of readPredictionCoverage(...).results. key: the storage spelling the write goes under.
 * Returns {ok:true,key,statements} or {ok:false,reason,key:null,statements:[]}.
 */
export function buildPredictionCommitProof(item,key){
 if(!item||item.commit!==false||(item.write!=='first_write'&&item.write!=='unique_holder'))return refuse('not_qualified');
 if(item.read!=='complete'&&item.read!=='incomplete')return refuse('not_qualified');
 const token=item.token,identity=token?.identity;
 if(!identity||typeof item.filmId!=='string'||!item.filmId||identity.survivor!==item.filmId)return refuse('identity_unproven');
 const film=item.filmId;
 const authorized=Array.isArray(identity.authorized)?[...identity.authorized].sort():null;
 if(!authorized||!authorized.length||new Set(authorized).size!==authorized.length)return refuse('identity_unproven');
 const keyPair=pairOf(key);
 if(!keyPair||!authorized.includes(key))return refuse('key_not_authorized');
 const pairs=authorized.map(pairOf);
 if(pairs.some(pair=>!pair))return refuse('identity_unproven');
 // A unique holder is ordinary work on that holder's key; a first write goes under the key the caller proved as the work key.
 if(!Array.isArray(identity.facts))return refuse('identity_unproven');
 const holders=identity.facts.filter(bag=>bag&&['pointer','fingerprint','lineage'].some(kind=>Array.isArray(bag[kind])&&bag[kind].length)).map(bag=>bag.spelling);
 if(item.write==='first_write'&&holders.length)return refuse('holder_present');
 if(item.write==='unique_holder'&&!(holders.length===1&&holders[0]===key))return refuse('key_not_holder');

 // ---- positive: identity of the key, the Film, its claims, revision, redirects and retirements ----
 const claims=Array.isArray(identity.claims)?identity.claims:null;
 if(!claims)return refuse('claim_unproven');
 const row=claim=>[String(claim.film),String(claim.scheme),String(claim.value)];
 // `owned` is every claim row of the Film itself (the resolver reads it by Film, apart from the rows read by pair); the Film's claim set is the invariant of decision 8.
 const owned=Array.isArray(identity.owned)?identity.owned.filter(claim=>claim&&claim.film===film&&SCHEMES.includes(claim.scheme)):null;
 if(!owned)return refuse('claim_unproven');
 const own=owned;
 const keyClaim=claims.find(claim=>claim&&claim.scheme===keyPair[0]&&claim.value===keyPair[1]);
 if(!keyClaim||keyClaim.film!==film||flag(keyClaim.trusted)!==1||flag(keyClaim.conflicting)!==0)return refuse('claim_unproven');
 const wanted=new Set([...own.map(claim=>pairText([claim.scheme,claim.value])),...pairs.map(pairText)]);
 const slice=claims.filter(claim=>claim&&wanted.has(pairText([claim.scheme,claim.value])));
 const sliceRows=slice.map(claim=>{const t=flag(claim.trusted),c=flag(claim.conflicting);return t==null||c==null?null:[...row(claim),t,c];});
 if(sliceRows.some(r=>!r))return refuse('claim_unproven');
 const slicePairs=[...wanted].map(text=>text.split('\t'));
 const revisions=(Array.isArray(identity.revisions)?identity.revisions:[]).filter(r=>r&&r.film===film);
 if(revisions.length!==1||!Number.isInteger(revisions[0].revision))return refuse('revision_unproven');
 const redirects=Array.isArray(identity.redirects)?identity.redirects:null;
 if(!redirects||redirects.some(r=>r&&r.from===film))return refuse('identity_unproven');
 const movies=authorized.filter(spelling=>spelling.startsWith('tmdb_')).map(spelling=>spelling.slice(5));
 const retirements=(Array.isArray(identity.retirements)?identity.retirements:[]).filter(r=>r&&movies.includes(String(r.movie)));
 if(keyPair[0]==='tmdb'&&activeRetired(retirements.map(r=>({seq:r.seq,kind:r.kind,movie:r.movie,supersedes:r.supersedes}))).includes(keyPair[1]))return refuse('identity_unproven');
 const decisionRows=retirements.map(r=>[r.seq,r.kind,String(r.movie),r.supersedes??null]);
 if(decisionRows.some(r=>!Number.isInteger(r[0])||typeof r[1]!=='string'))return refuse('identity_unproven');
 const statements=[];
 statements.push(statement("(SELECT COUNT(*) FROM film WHERE id=?)=1 AND (SELECT COUNT(*) FROM film_redirect WHERE from_id=?)=0 AND (SELECT COUNT(*) FROM canonical_revision WHERE kind='film' AND id=? AND revision=?)=1",[film,film,film,revisions[0].revision]));
 statements.push(statement(CLAIMS_EQUAL,[JSON.stringify(slicePairs),sliceRows.length,JSON.stringify(sliceRows),sliceRows.length]));
 const ownRows=own.map(claim=>{const t=flag(claim.trusted),c=flag(claim.conflicting);return t==null||c==null?null:[...row(claim),t,c];});
 if(ownRows.some(r=>!r))return refuse('claim_unproven');
 statements.push(statement(OWNED_EQUAL,[film,ownRows.length,JSON.stringify(ownRows),film,ownRows.length]));
 statements.push(statement(DECISIONS_EQUAL,[JSON.stringify(movies),decisionRows.length,JSON.stringify(decisionRows),decisionRows.length]));

 // ---- negative: no other authorized spelling holds a pointer, fingerprint or lineage row ----
 const others=authorized.filter(spelling=>spelling!==key);
 if(others.length)statements.push(statement("NOT EXISTS (SELECT 1 FROM prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))) AND NOT EXISTS (SELECT 1 FROM prediction_fingerprint WHERE film_id IN (SELECT value FROM json_each(?))) AND NOT EXISTS (SELECT 1 FROM prediction_lineage WHERE film_id IN (SELECT value FROM json_each(?)))",[JSON.stringify(others),JSON.stringify(others),JSON.stringify(others)]));

 // ---- coverage: the marker, the link document, every record read, and the settlement that was claimed ----
 const cover=token.generation!=null&&token.mode!=null&&typeof token.linkEtag==='string'&&Array.isArray(token.records)?token:null;
 if(!cover||cover.mode!=='d1'||!Number.isInteger(cover.generation))return refuse('coverage_unproven');
 statements.push(statement("(SELECT COUNT(*) FROM ratings_domain_authority WHERE id=1 AND mode=? AND cutover IS ? AND generation=?)=1 AND (SELECT COUNT(*) FROM ratings_document WHERE key=? AND part=0 AND etag=?)=1",[cover.mode,cover.cutover??null,cover.generation,LINKS_KEY,cover.linkEtag]));
 for(const record of cover.records){
  if(!record||typeof record.key!=='string'||!record.key)return refuse('coverage_unproven');
  const documentKey=RECORD_PREFIX+record.key+'.json';
  if(record.etag==null)statements.push(statement('(SELECT COUNT(*) FROM ratings_document WHERE key=?)=0',[documentKey]));
  else if(typeof record.etag==='string')statements.push(statement('(SELECT COUNT(*) FROM ratings_document WHERE key=? AND part=0 AND etag=?)=1',[documentKey,record.etag]));
  else return refuse('coverage_unproven');
 }
 const settlementPairs=Array.isArray(cover.pairs)?cover.pairs:null;
 if(!settlementPairs)return refuse('coverage_unproven');
 if(settlementPairs.length){
  const settlement=cover.settlement;
  if(!settlement||!Array.isArray(settlement.claims)||!Array.isArray(settlement.retired))return refuse('coverage_unproven');
  const rows=settlement.claims.map(c=>{const t=flag(c.trusted),k=flag(c.conflicting),r=flag(c.redirected),p=flag(c.present);return [t,k,r,p].includes(null)?null:[String(c.film),String(c.scheme),String(c.value),t,k,r,p];});
  if(rows.some(r=>!r))return refuse('coverage_unproven');
  const candidateMovies=settlementPairs.filter(pair=>pair[0]==='tmdb').map(pair=>String(pair[1]));
  const retired=settlement.retired.map(String).sort();
  statements.push(statement(SETTLEMENT_EQUAL,[JSON.stringify(settlementPairs),rows.length,JSON.stringify(rows),rows.length]));
  statements.push(statement('('+RETIRED_ACTIVE+')=? AND ('+RETIRED_ACTIVE+' AND d.movie_id IN (SELECT value FROM json_each(?)))=?',[JSON.stringify(candidateMovies),retired.length,JSON.stringify(candidateMovies),JSON.stringify(retired),retired.length]));
 }
 return {ok:true,reason:null,key,statements};
}
