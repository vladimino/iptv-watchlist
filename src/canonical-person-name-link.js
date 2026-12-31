// AIR-1013 / ADR 0276. Joins the Letterboxd and the TMDB source record of one human from the evidence of ONE Film: the Letterboxd credit and the TMDB response of that Film name the person identically in the same
// role (src/domain/person-name-link.js). The TMDB credits of the Film need not be stored: the response is the evidence. The evidence is kept as a bridge assertion `tmdb_person=<id>` on the Letterboxd record
// (ADR 0236 decision 2), so (a) when the TMDB Person exists the two are merged through the ordinary reversible ledger (`mergePersons`, basis `external_bridge`), and (b) when it does not yet exist, the claim of
// the key makes the later admission of its TMDB record join this Person (src/canonical-person-shadow.js `planRecord`). Never automatic: a rejected row of the pair, a split or reverted merge of one of its
// records (ADR 0242), the owner's «Это разные люди» of the two People (`person_duplicate_dismissal`, AIR-1311), another TMDB identity on the Letterboxd side, another Letterboxd identity on the TMDB side, the id asserted by a third Person, disagreeing
// IMDb or Wikidata keys, and any ambiguity. Every batch re-proves those facts and the revisions read. Replay writes nothing. A failure is reported, never thrown, so the caller's credit writes are not blocked;
// the next run of the same Film decides again from stored facts. There is no queue, flag, state table or migration, and nothing here runs on a GET.
import {database,failed,many,one} from './film-person-authority.js';
import {readPersonSchema} from './canonical-person-key.js';
import {writeRecordEvidence} from './canonical-person-evidence-writer.js';
import {mergePersons} from './canonical-person-membership.js';
import {readDifferentPersonPairs} from './person-same-film-facts.js';
import {evidenceDigest} from './domain/canonical-person-membership.js';
import {matchCreditNames} from './domain/person-name-link.js';

export const NAME_LINK_RULE='film_original_name';

const FILM_ANCHOR="EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND film_id<>?) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.film_id=? AND r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq))";
// ADR 0283: a Film admitted as TMDB TV (ADR 0262). Exactly ONE trusted TMDB row of either kind exists on the Film and it is this `tmdb_tv` id, not conflicting and held by no other Film; an untrusted movie id changes
// nothing. The same rule makes the id the TV anchor of enrichment (`computeAnchors`, ADR 0328).
const TV_ANCHOR="EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb_tv' AND value=? AND trusted=1 AND conflicting=0) AND (SELECT COUNT(*) FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv') AND trusted=1)=1 AND NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb_tv' AND value=? AND trusted=1 AND film_id<>?)";
const anchorGuard=(filmId,tmdbId,scheme)=>scheme==='tmdb_tv'?{sql:TV_ANCHOR,params:[filmId,tmdbId,filmId,tmdbId,filmId]}:{sql:FILM_ANCHOR,params:[filmId,tmdbId,tmdbId,filmId,filmId,tmdbId]};
// -> the TV id the link of this Film may use, or null. One indexed read.
export async function readTvLinkAnchor(db,filmId){
 const out=await db.prepare("SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb_tv' AND trusted=1").bind(filmId).all();
 if(out?.results?.length!==1)return null;
 const id=String(out.results[0].value),anchor=anchorGuard(filmId,id,'tmdb_tv');
 const check=await db.prepare('SELECT CASE WHEN '+anchor.sql+' THEN 1 ELSE 0 END AS ok').bind(...anchor.params).all();
 return Number(check?.results?.[0]?.ok)===1?id:null;
}
const IN_LIST='(SELECT value FROM json_each(?))';
const unique=values=>[...new Set(values)];
const letterboxdRecords=slug=>['person:actor/'+slug,'person:director/'+slug];
const tmdbRecords=id=>['person:tmdb_actor/'+id,'person:tmdb_director/'+id];
const recordOfRole=(slug,role)=>'person:'+role+'/'+slug;
const trustedRow=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;

// The stored facts of every pair, read once (indexed, one statement per fact kind however long the cast). The holders of different pairs are disjoint (one slug, one id), so one read serves them all.
// Revisions are read BEFORE the evidence, so the evidence a write is decided on is never older than the revision that fences it.
async function readFacts(db,filmId,pairs){
 const letterboxd=pairs.flatMap(pair=>letterboxdRecords(pair.slug)),all=JSON.stringify(unique([...letterboxd,...pairs.flatMap(pair=>tmdbRecords(pair.tmdbId))]));
 const holderOf=new Map((await many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN '+IN_LIST,[all])).map(row=>[row.record_id,row.person_id]));
 const holders=JSON.stringify(unique(holderOf.values()));
 const revisions=new Map((await many(db,"SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN "+IN_LIST,[holders])).map(row=>[row.id,Number(row.revision)]));
 const members=await many(db,'SELECT record_id,person_id FROM person_record WHERE person_id IN '+IN_LIST,[holders]);
 const rows=await many(db,'SELECT r.person_id,e.record_id,e.scheme,e.value,e.trusted,e.conflicting FROM person_record r JOIN person_record_external_id e ON e.record_id=r.record_id WHERE r.person_id IN '+IN_LIST,[holders]);
 const asserted=await many(db,"SELECT e.value,r.person_id FROM person_record_external_id e JOIN person_record r ON r.record_id=e.record_id WHERE e.scheme='tmdb_person' AND e.value IN "+IN_LIST+" AND e.trusted=1 AND e.conflicting=0",[JSON.stringify(unique(pairs.map(pair=>pair.tmdbId)))]);
 const split=new Set((await many(db,"SELECT m.record_id FROM person_merge_member m JOIN person_merge p ON p.merge_id=m.merge_id WHERE m.record_id IN "+IN_LIST+" AND p.kind='split'",[all])).map(row=>row.record_id));
 const credits=new Set((await many(db,'SELECT record_id,role FROM film_person_credit_record WHERE film_id=? AND record_id IN '+IN_LIST,[filmId,JSON.stringify(letterboxd)])).map(row=>row.record_id+'\n'+row.role));
 const different=await readDifferentPersonPairs(db,unique(holderOf.values()));
 return {holderOf,revisions,members,rows,asserted,split,credits,different};
}

// What may be done with one matched pair, from the stored facts alone.
function judge(pair,facts){
 const {slug,tmdbId}=pair,left=letterboxdRecords(slug),right=tmdbRecords(tmdbId);
 const holdersOf=ids=>unique(ids.map(id=>facts.holderOf.get(id)).filter(Boolean));
 const lefts=holdersOf(left),rights=holdersOf(right);
 if(!lefts.length)return {status:'skipped',reason:'letterboxd_record_missing'};
 if(lefts.length>1)return {status:'conflicts',reason:'letterboxd_records_split'};
 if(rights.length>1)return {status:'conflicts',reason:'tmdb_records_split'};
 const letterboxd=lefts[0],tmdb=rights[0]??null;
 if(tmdb===letterboxd)return {status:'already',letterboxd};
 if(tmdb&&facts.different.pairs.has([letterboxd,tmdb].sort().join('\u0000')))return {status:'conflicts',reason:'declared_different'};
 const rowsOf=person=>facts.rows.filter(row=>row.person_id===person),membersOf=person=>facts.members.filter(row=>row.person_id===person).map(row=>row.record_id);
 const mine=rowsOf(letterboxd),theirs=tmdb?rowsOf(tmdb):[];
 if([...mine,...theirs].some(row=>Number(row.conflicting)===1&&((row.scheme==='tmdb_person'&&row.value===tmdbId)||(row.scheme==='letterboxd_person'&&row.value===slug))))return {status:'conflicts',reason:'rejected'};
 if([...left,...right].some(id=>facts.split.has(id)))return {status:'conflicts',reason:'split'};
 if(membersOf(letterboxd).some(id=>id.startsWith('person:tmdb_')&&!right.includes(id))||mine.some(row=>row.scheme==='tmdb_person'&&trustedRow(row)&&row.value!==tmdbId))return {status:'conflicts',reason:'other_tmdb_identity'};
 if(tmdb&&(membersOf(tmdb).some(id=>/^person:(actor|director)\//.test(id)&&!left.includes(id))||theirs.some(row=>row.scheme==='letterboxd_person'&&trustedRow(row)&&row.value!==slug)))return {status:'conflicts',reason:'other_letterboxd_identity'};
 if(facts.asserted.some(row=>row.value===tmdbId&&row.person_id!==letterboxd&&row.person_id!==tmdb))return {status:'conflicts',reason:'tmdb_id_held_elsewhere'};
 for(const scheme of ['imdb_nm','wikidata']){
  const values=list=>new Set(list.filter(row=>row.scheme===scheme&&trustedRow(row)).map(row=>row.value));
  const a=values(mine),b=values(theirs);
  if(a.size&&b.size&&![...a].some(value=>b.has(value)))return {status:'conflicts',reason:'bridge_keys_disagree'};
 }
 const role=pair.roles.find(item=>facts.credits.has(recordOfRole(slug,item)+'\n'+item));
 if(!role)return {status:'skipped',reason:'not_credited'};
 const stored=mine.some(row=>row.scheme==='tmdb_person'&&row.value===tmdbId&&trustedRow(row));
 if(!tmdb&&stored)return {status:'already',letterboxd};
 // the ids the two holders are known by (their own and the retired ones), for the in-batch fence on the owner's «different»
 const current=[...facts.different.ids].filter(([,now])=>now===letterboxd||now===tmdb);
 return {status:tmdb?'linked':'claimed',letterboxd,tmdb,role,recordId:recordOfRole(slug,role),stored,current};
}

// The facts of `judge`, asserted again inside the writing batch (the revisions of both Persons are fenced by the writers themselves).
function guardsFor(filmId,tmdbId,scheme,pair,plan,fence){
 const left=letterboxdRecords(pair.slug),right=tmdbRecords(pair.tmdbId),holders=JSON.stringify([plan.letterboxd,...(plan.tmdb?[plan.tmdb]:[])]);
 return [
  ...fence,
  anchorGuard(filmId,tmdbId,scheme),
  ...(plan.tmdb?[{sql:"NOT EXISTS (SELECT 1 FROM person_duplicate_dismissal d JOIN json_each(?) a ON json_extract(a.value,'$[0]')=d.person_low JOIN json_each(?) b ON json_extract(b.value,'$[0]')=d.person_high WHERE json_extract(a.value,'$[1]')<>json_extract(b.value,'$[1]'))",params:[JSON.stringify(plan.current),JSON.stringify(plan.current)]}]:[]),
  {sql:'EXISTS (SELECT 1 FROM film_person_credit_record WHERE film_id=? AND record_id=? AND role=?)',params:[filmId,plan.recordId,plan.role]},
  {sql:"NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN "+IN_LIST+") AND conflicting=1 AND ((scheme='tmdb_person' AND value=?) OR (scheme='letterboxd_person' AND value=?)))",params:[holders,pair.tmdbId,pair.slug]},
  {sql:"NOT EXISTS (SELECT 1 FROM person_merge_member m JOIN person_merge p ON p.merge_id=m.merge_id WHERE m.record_id IN "+IN_LIST+" AND p.kind='split')",params:[JSON.stringify([...left,...right])]},
  {sql:"NOT EXISTS (SELECT 1 FROM person_record WHERE person_id=? AND record_id GLOB 'person:tmdb_*' AND record_id NOT IN (?,?)) AND NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id=?) AND scheme='tmdb_person' AND trusted=1 AND conflicting=0 AND value<>?)",params:[plan.letterboxd,...right,plan.letterboxd,pair.tmdbId]},
  // a TMDB record admitted after the read holds the id by its native key, with no bridge row
  {sql:'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id IN (?,?) AND person_id NOT IN '+IN_LIST+')',params:[...right,holders]},
  {sql:"NOT EXISTS (SELECT 1 FROM person_record_external_id e JOIN person_record r ON r.record_id=e.record_id WHERE e.scheme='tmdb_person' AND e.value=? AND e.trusted=1 AND e.conflicting=0 AND r.person_id NOT IN "+IN_LIST+")",params:[pair.tmdbId,holders]},
 ];
}

// -> false when `canWrite` stopped the pair between its two writes (the evidence is kept and the next run merges from it).
async function apply(env,{filmId,tmdbId,scheme,at,canWrite,guards:fence=[]},pair,plan,revisions){
 const guards=guardsFor(filmId,tmdbId,scheme,pair,plan,fence);
 let revision=revisions.get(plan.letterboxd)??0;
 if(!plan.stored){
  const written=await writeRecordEvidence(env,{personId:plan.letterboxd,expectedRevision:revision,at,guards,records:[{recordId:plan.recordId,source:'letterboxd',externalIds:[{scheme:'tmdb_person',value:pair.tmdbId,trusted:true,source:'tmdb',obtained:'bridge',observedAt:at,provenance:{rule:NAME_LINK_RULE,film:filmId,...(scheme==='tmdb_tv'?{tmdbTv:tmdbId}:{tmdbMovie:tmdbId}),role:plan.role,names:pair.names}}]}]});
  revision=written.revision;
 }
 if(!plan.tmdb)return true;
 if(!plan.stored&&canWrite&&!await canWrite())return false;
 const personIds=[plan.letterboxd,plan.tmdb];
 const mergeId=NAME_LINK_RULE+':'+await evidenceDigest({slug:pair.slug,tmdbId:pair.tmdbId,personIds:[...personIds].sort()});
 await mergePersons(env,{mergeId,personIds,expectedRevisions:{[plan.letterboxd]:revision,[plan.tmdb]:revisions.get(plan.tmdb)??0},basis:'external_bridge',guards,at});
 return true;
}

// THE PER-FILM ENTRY POINT (C1 credits step, and the later backfill over existing Films: it depends on no tick, lease or plan). `letterboxd` and `tmdb` are the complete credit lists of the two sources for this Film
// ([{role,key,name,nameOnly?}] and [{role,key,name,originalName}]); `tmdbId` is what the TMDB list answers for: the Film's trusted TMDB movie, or with `tmdbScheme:'tmdb_tv'` its TV anchor (ADR 0283). The Letterboxd credits must already be stored.
// `preview:true` writes nothing and answers what would be linked or claimed. `limit` bounds how many pairs are WRITTEN by this call (D1 bounds the queries of one invocation; a failing pair does not use it up, and at most four times `limit` are attempted), and `canWrite` (optional, async) is asked before
// every writing batch (a pair has two: the evidence and the merge); `guards` (optional, [{sql,params}]) are the caller's fence, asserted inside every batch; the rest are returned as `deferred` and are decided again by the next run. A merge the stored evidence refuses (`person_merge_unproven`) is a conflict, not a failure: a retry cannot change it.
// Returns {state: 'done'|'inactive'|'unanchored'|'unavailable', linked, claimed, already, skipped, conflicts, ambiguous, failed, deferred}; it throws only for an invalid call.
export async function linkFilmCreditNames(env,input){
 const filmId=input?.filmId,tmdbId=String(input?.tmdbId??''),at=input?.at,limit=input?.limit??null,scheme=input?.tmdbScheme??'tmdb';
 if(!['tmdb','tmdb_tv'].includes(scheme)||typeof filmId!=='string'||!filmId.startsWith('film:')||!/^[1-9][0-9]*$/.test(tmdbId)||typeof at!=='string'||!at||!Array.isArray(input.letterboxd)||!Array.isArray(input.tmdb)||(limit!==null&&!(Number.isInteger(limit)&&limit>=0)))throw failed('film_person_invalid');
 // the owner's contained-name rule (AIR-1311) is automatic merging, so it follows that switch
 const matched=matchCreditNames({letterboxd:input.letterboxd,tmdb:input.tmdb,contained:env?.PERSON_AUTO_MERGE==='on'});
 const out={state:'done',linked:[],claimed:[],already:[],skipped:[],conflicts:[...matched.conflicts],ambiguous:matched.ambiguous,failed:[],deferred:[]};
 if(!matched.pairs.length)return out;
 const codeOf=error=>error?.code||'film_person_unavailable';
 let facts;
 try{
  const schema=await readPersonSchema(env);
  // The merge has no legacy projection and the claim rules are enforced in canonical mode only: before the switch nothing is linked.
  if(schema.verdict!=='ready'||schema.mode!=='canonical')return {...out,state:'inactive'};
  const db=database(env),anchor=anchorGuard(filmId,tmdbId,scheme);
  if(Number((await one(db,'SELECT CASE WHEN '+anchor.sql+' THEN 1 ELSE 0 END AS ok',anchor.params))?.ok)!==1)return {...out,state:'unanchored'};
  facts=await readFacts(db,filmId,matched.pairs);
 }catch(error){return {...out,state:'unavailable',failed:[{code:codeOf(error)}]};}
 let writes=0,attempts=0;
 for(const pair of matched.pairs){
  const ref={slug:pair.slug,tmdbId:pair.tmdbId};
  const plan=judge(pair,facts);
  if(plan.status!=='linked'&&plan.status!=='claimed'){out[plan.status].push({...ref,...(plan.reason?{reason:plan.reason}:{personId:plan.letterboxd})});continue;}
  // AIR-1311: a preview reports what the stored facts allow and writes nothing
  if(input.preview){out[plan.status].push({...ref,personId:plan.letterboxd});continue;}
  if((limit!==null&&(writes>=limit||attempts>=limit*4))||(input.canWrite&&!await input.canWrite())){out.deferred.push(ref);continue;}
  attempts+=1;
  try{
   if(!await apply(env,{filmId,tmdbId,scheme,at,canWrite:input.canWrite,guards:input.guards},pair,plan,facts.revisions)){out.deferred.push(ref);continue;}
   out[plan.status].push({...ref,personId:plan.letterboxd});
   writes+=1;
  }catch(error){
   // a refusal that a retry cannot change does not count toward the attempts, so it never keeps later pairs from being reached
   if(codeOf(error)==='person_merge_unproven'){out.conflicts.push({...ref,reason:'merge_unproven'});attempts-=1;}
   else out.failed.push({...ref,code:codeOf(error)});
  }
 }
 return out;
}
