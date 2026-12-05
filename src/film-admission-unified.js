// AIR-807 / ADR 0241 (Accepted), slice S2. The ONE admission commit and the cross-scheme reservation. DORMANT: nothing imports this module from a Worker route, job, cron, producer or Admin action, it is not bundled, it
// writes nothing at import, and at the admission marker `r2` or `closed` (or while the marker migration is absent) every entry point refuses BEFORE its first effect (`letterboxd_admission_closed`). It adds no table, queue,
// scheduler, flag, schema or SQL file and makes no external call: it composes the existing fenced `mutateFilm` batch, canonical receipts, operation-key protocol, evidence ledger and admission/ledger predicates.
//
// WHAT IT DECIDES (decisions 2, 3, 5 and 7 of ADR 0241):
// 1. OWNER SETS. Every VERIFIED claim of the input (the movie TMDB id as `tmdb`, the Letterboxd id as `letterboxd`) is resolved to the Film that holds it as a trusted, non-conflicting claim, following `film_redirect`.
//    - no holder of either claim and a valid proof: MINT `film:tmdb:<n>` (a stable entity key, ADR 0217 decision 4). The ONLY case that creates a Film;
//    - exactly one distinct owner: REUSE it whatever its id looks like (`film:<lid>`, a slug, a non-literal id) and add only the claims the proof verified;
//    - two distinct owners: `conflict`, nothing written, no merge;
//    - a holder that is untrusted, conflicting, retired, redirected into nothing or under a ledger veto is NOT an empty owner set: it is a refusal, never a mint;
//    - an owner that already holds a DIFFERENT trusted value of a single-valued scheme (`tmdb`, `letterboxd`): `conflict` (the partial unique index does not stop it, the batch asserts it).
//    An existing Film with only one of the two claims is not blocked in its lifecycle; the missing claim is added here only because THIS proof verified it, and is never manufactured otherwise.
// 2. ONE FENCED BATCH: the Film, every verified claim, the proof digest on each claim, the admission row, the evidence row and the receipt tail of EVERY owned attempt (one or two receipts) commit together or not at all.
//    Re-asserted INSIDE the batch (not only read before it): marker generation, admission marker `d1` generation, the revision of the target, redirect source / retirement, the holder and count of each claim, the single-valued guards,
//    the ledger veto, the lid-only table, the admission-row keep-first predicates, the exact proof digest of each claim just written, and each owned receipt (pending, this request, this attempt, inside its window).
//    A failed assertion fails the whole batch; the coordinator re-reads and re-plans in a new reservation (a Film that now exists becomes an attach or present outcome).
// 3. ORDERED RESERVATION, NO HOLD-AND-WAIT. `admission:lid:<lid>` and `admission:tmdb:<n>` live under the ONE existing admission origin. Keys are acquired in ascending string order (`lid` before `tmdb`), nesting the higher key
//    inside the run of the lower one; an attempt never waits on a lower key while holding a higher one. A TMDB-first attempt (only the movie id known) holds the TMDB key while its bounded `acquire` learns the lid; the lid key sorts
//    BEFORE the held key, so it RELEASES the held key (abandons its own receipt), keeps the acquired proof in the attempt (`pendingEvidence`) and reserves lid then tmdb. A live reservation of either key is `wait` for another source
//    (nonblocking: it never sleeps, steals or polls). Expiry and crash use the receipt's attempt window and the existing reconcile.
// WHAT IT DOES NOT DO: no Discovery, Watchlist, Diary, rated, inferred or Producer wiring; no identity reader change; no `proven_absent`, lid-only or absence rule; no reverse lookup (S4), typed evidence reader (S3) or source adoption
// (S5 to S8); no inferred pair or raw source id is ever admitted (the proof must be a `page_check` with a digest).
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {RETRY_POLICY,digestOf} from './canonical-receipts.js';
import {ownedAttemptCondition,runOperationKey} from './receipt-operation-key.js';
import {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN} from './canonical-rated-admission-producer.js';
import {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority} from './letterboxd-admission-authority.js';
import {admissionOperationKey} from './letterboxd-admission-d1.js';
import {hasLidAdmissionTable} from './film-admission.js';
import {evidenceInsertStatement,identityEvidenceStatus} from './identity-evidence.js';
import {claimLedgerGuard,readClaimLedgerVeto} from './claim-ledger-veto.js';

export const UNIFIED_ADMISSION_ORIGIN=RATED_ADMISSION_ORIGIN;
export const UNIFIED_ADMISSION_SOURCE='unified_admission';
export const UNIFIED_RECEIPT_KEY='d1';
// The schemes whose trusted value is single-valued on one Film (ADR 0241 decision 3, rule 5).
export const SINGLE_VALUED_SCHEMES=Object.freeze(['tmdb','letterboxd']);
// The only proof kind. A raw source id, an inferred title/year pair or a candidate is never a proof (ADR 0241 decision 4).
export const PROOF_KINDS=Object.freeze(['page_check']);
export const ROUNDS=3;
export const REDIRECT_HOPS=8;
export const BATCH_ITEM_CAP=10;
// Failures that stop a whole pass (the marker, the fence, the database), as opposed to one Film's typed refusal (ADR 0228, AIR-711).
export const SYSTEMIC=Object.freeze(new Set(['letterboxd_admission_closed','letterboxd_admission_unavailable','film_person_not_open','film_person_held','film_person_fence','film_person_unavailable','film_person_generation_moved','letterboxd_epoch_fence','receipt_schema_missing','receipt_baseline_missing','receipt_operation_key_missing','receipt_operation_key_invalid']));

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const HEX64=/^[0-9a-f]{64}$/;
const SHORT=/^[A-Za-z0-9_-]{1,40}$/;
const RETIRED_SQL="SELECT 1 AS hit FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq) LIMIT 1";
const RETIRED_GUARD="NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq))";
const stable=value=>JSON.stringify(value===undefined?null:value);
const clockOf=now=>typeof now==='function'?now:()=>(now||new Date().toISOString());
const own=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
const mintId=tmdb=>'film:tmdb:'+tmdb;
const keyOfScheme=(scheme,value)=>scheme==='lid'?admissionOperationKey({lid:value}):'admission:tmdb:'+value;

// Pure. The keys of the identities an attempt knows, in the total order of decision 7 (string order of the key: `admission:lid:` before `admission:tmdb:`).
export function admissionKeysOf({lid=null,tmdb=null}={}){
 const keys=[];
 if(lid!==null&&lid!==undefined){if(!LID.test(String(lid)))throw failed('film_person_invalid');keys.push(keyOfScheme('lid',String(lid)));}
 if(tmdb!==null&&tmdb!==undefined){if(!TMDB.test(String(tmdb)))throw failed('film_person_invalid');keys.push(keyOfScheme('tmdb',String(tmdb)));}
 if(!keys.length)throw failed('film_person_invalid');
 return [...new Set(keys)].sort();
}

// Pure. The proof of a VERIFIED pair: a movie TMDB id and a Letterboxd id that one page check named, with the digest of that check. -> {ok:true, proof} | {ok:false, reason}. Never a title/year match or a raw id.
export function verifiedPair(input){
 const refuse=reason=>({ok:false,reason});
 if(!input||typeof input!=='object'||Array.isArray(input))return refuse('not_verified');
 const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))return refuse('invalid_tmdb');
 if(typeof input.lid!=='string'||!LID.test(input.lid)||input.lid.startsWith('tmdb_'))return refuse('invalid_lid');
 if(!PROOF_KINDS.includes(input.kind))return refuse('proof_kind_not_allowed');
 if(typeof input.proofDigest!=='string'||!HEX64.test(input.proofDigest))return refuse('proof_digest_missing');
 const code=input.sourceCode===undefined?input.lid:input.sourceCode;
 if(typeof code!=='string'||!SHORT.test(code))return refuse('invalid_source_code');
 return {ok:true,proof:{tmdb,lid:input.lid,kind:input.kind,proofDigest:input.proofDigest,sourceCode:code,
  title:typeof input.title==='string'&&input.title.trim()?input.title.trim():null,year:Number.isInteger(input.year)?input.year:null}};
}

async function redirectChain(db,id){
 const chain=[];
 let current=id;
 for(let hop=0;hop<=REDIRECT_HOPS;hop++){
  const row=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[current]);
  if(!row)return {id:current,chain};
  chain.push([current,row.to_film_id]);
  current=row.to_film_id;
 }
 throw failed('film_person_redirect');
}

// Read-only. The holders of the verified claims, after redirects. -> {schemes:{tmdb:{value,holder,resolved,chain,blocked}, letterboxd?:{...}}}
// `holder` is the Film whose trusted, non-conflicting row carries the value (null: no row at all); `blocked` is a row that is untrusted or conflicting, or a second row beside the owner's: never an empty set.
export async function resolveOwners(env,{tmdb,lid=null}={}){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[['tmdb',String(tmdb)]];
 if(lid!==null&&lid!==undefined)wanted.push(['letterboxd',String(lid)]);
 const schemes={};
 for(const [scheme,value] of wanted){
  const rows=await many(db,'SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme=? AND value=?',[scheme,value]);
  const trusted=rows.filter(own);
  const holder=trusted.length===1?trusted[0].film_id:null;
  const blocked=rows.length>0&&(trusted.length!==1||rows.length!==1);
  let resolved=null,chain=[];
  if(holder){const followed=await redirectChain(db,holder);resolved=followed.id;chain=followed.chain;}
  schemes[scheme]={value,holder,resolved,chain,blocked,rows:rows.length};
 }
 return {schemes};
}

const outcomeOf=(outcome,base,extra={})=>({outcome,tmdb:base.tmdb,lid:base.lid??null,...extra});

// Read-only. The plan of ONE admission against D1. `lid` may be null (a TMDB-first attempt that holds only the movie id: it plans the target to reserve). The outcome:
//   mint | attach | present   what the commit would do (`add`: the claims it would write, `id`, `revision`, `holders`, `chains`)
//   conflict                  nothing is written; `reason` names why (split_owners, second_trusted_value, claim_held_untrusted_or_conflicting, film_has_untrusted_claim, tmdb_retired, lid_only_present, code_on_other_film, other_code_on_film, ledger_refuted)
//   refused                   the ledger does not prove the pair (not_proved): never a mint, never a conflict of owners
//   redirect                  a redirect that does not resolve: non-terminal, repeated later
export async function planUnifiedAdmission(env,{tmdb,lid=null}={}){
 const t=typeof tmdb==='number'?String(tmdb):tmdb;
 if(typeof t!=='string'||!TMDB.test(t))throw failed('film_person_invalid');
 if(lid!==null&&lid!==undefined&&(typeof lid!=='string'||!LID.test(lid)))throw failed('film_person_invalid');
 const l=lid===undefined?null:lid;
 const base={tmdb:t,lid:l};
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 // The dormant lid-only Film (ADR 0217 decision 5b) is never attached or duplicated by a TMDB-proved admission.
 const lidTable=await hasLidAdmissionTable(db);
 if(l&&lidTable&&await one(db,'SELECT film_id FROM film_lid_admission WHERE lid=?',[l]))return outcomeOf('conflict',base,{reason:'lid_only_present'});
 let owners;
 try{owners=await resolveOwners(env,base);}
 catch(error){if(error?.code==='film_person_redirect')return outcomeOf('redirect',base);throw error;}
 for(const scheme of Object.keys(owners.schemes))if(owners.schemes[scheme].blocked)return outcomeOf('conflict',base,{reason:'claim_held_untrusted_or_conflicting',scheme});
 const resolved=new Set(Object.values(owners.schemes).map(item=>item.resolved).filter(Boolean));
 if(resolved.size>1)return outcomeOf('conflict',base,{reason:'split_owners',owners:[...resolved].sort()});
 if(await one(db,RETIRED_SQL,[t]))return outcomeOf('conflict',base,{reason:'tmdb_retired'});
 // The ledger veto of AIR-624 (ADR 0184): only for a full pair, only while the ledger exists. An absent row is not a refusal; an unresolved or restricted proposition is not proof.
 const ledger=(await identityEvidenceStatus(env))==='ready';
 if(l&&ledger){
  const veto=await readClaimLedgerVeto(db,{lid:l,tmdb:t});
  if(veto)return veto.verdict==='conflict'?outcomeOf('conflict',base,{reason:'ledger_refuted',detail:veto.reason}):outcomeOf('refused',base,{reason:'not_proved',detail:veto.reason});
 }
 const owner=[...resolved][0]??null;
 const id=owner||mintId(t);
 const holders={tmdb:owners.schemes.tmdb.holder,letterboxd:l?owners.schemes.letterboxd.holder:null};
 const chains=[...owners.schemes.tmdb.chain,...(l?owners.schemes.letterboxd.chain:[])];
 // Minting over a redirect source would resurrect a merged-away Film.
 if(!owner&&await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=?',[id]))return outcomeOf('redirect',base,{id});
 const claimed=l?['tmdb','letterboxd']:['tmdb'];
 const values={tmdb:t,letterboxd:l};
 // Rule 5: the target already holds a different trusted value of a claimed single-valued scheme, or an untrusted/conflicting claim of one.
 const heldRows=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','letterboxd')",[id]);
 for(const scheme of claimed){
  if(heldRows.some(row=>row.scheme===scheme&&own(row)&&row.value!==values[scheme]))return outcomeOf('conflict',base,{reason:'second_trusted_value',scheme,id});
 }
 if(heldRows.some(row=>claimed.includes(row.scheme)&&!own(row)))return outcomeOf('conflict',base,{reason:'film_has_untrusted_claim',id});
 const film=await one(db,'SELECT canonical_identity FROM film WHERE id=?',[id]);
 if(film&&film.canonical_identity!=null&&film.canonical_identity!=='tmdb:'+t)return outcomeOf('conflict',base,{reason:'canonical_identity_mismatch',id});
 let admission=null;
 if(l){
  const holder=await one(db,'SELECT film_id FROM film_rated_admission WHERE source_code=?',[l]);
  if(holder&&holder.film_id!==id)return outcomeOf('conflict',base,{reason:'code_on_other_film',id});
  admission=await one(db,'SELECT tmdb,source_code FROM film_rated_admission WHERE film_id=?',[id]);
  if(admission&&(admission.tmdb!==t||admission.source_code!==l))return outcomeOf('conflict',base,{reason:'other_code_on_film',id});
 }
 const revision=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[id]))?.revision??0);
 const exists=!!film;
 const add=claimed.filter(scheme=>!holders[scheme]);
 // The lid a TMDB-first attempt may read from D1 itself: no external call is needed once the owner holds it.
 const heldLid=owner?(heldRows.find(row=>row.scheme==='letterboxd'&&own(row))?.value??null):null;
 const complete=!add.length&&!!owner&&(!l||!!admission);
 return outcomeOf(complete?'present':owner?'attach':'mint',base,{id,exists,revision,holders,chains,add,heldLid,ledger,lidTable,admission:!!admission});
}

// Pure. The statements of ONE admission batch after the head. `plan` is a mint/attach plan with a full pair; `proof` is the verifiedPair().proof; `marks` are the owned receipts: [{requestId,attempt,now,target,operationKey}].
// Every assertion is a statement of the fenced batch: a false condition sets film_person_cas.ok to 0, the CHECK fails and the batch rolls back whole.
export function unifiedStatements({plan,proof,at,requestId,admissionCondition,marks,evidence=null,boundDeadline=false}){
 if(!plan||(plan.outcome!=='mint'&&plan.outcome!=='attach')||!plan.lid)throw failed('film_person_invalid');
 if(!Array.isArray(marks)||marks.length<1||marks.length>2)throw failed('film_person_invalid');
 const A=fenced.assertSql;
 const id=plan.id,t=plan.tmdb,l=plan.lid;
 const values={tmdb:t,letterboxd:l};
 const statements=[];
 statements.push(authorityAssertion(A,admissionCondition));
 // the target is not a redirect source; a holder that is one resolves through exactly the chain that was read
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id]]);
 for(const [from,to] of plan.chains)statements.push([A('EXISTS (SELECT 1 FROM film_redirect WHERE from_id=? AND to_film_id=?)'),[from,to]]);
 // owner sets: no row of either claimed value except the holder's own trusted one, and exactly that one when a holder was found
 for(const scheme of SINGLE_VALUED_SCHEMES){
  const holder=plan.holders[scheme]??null;
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme=? AND value=? AND NOT (film_id IS ? AND trusted=1 AND conflicting=0))'),[scheme,values[scheme],holder]]);
  statements.push([A('(SELECT COUNT(*) FROM film_external_id WHERE scheme=? AND value=?)=?'),[scheme,values[scheme],holder?1:0]]);
  // single-valued guard: no different trusted value and no untrusted or conflicting claim of the scheme on the target
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value<>? AND trusted=1 AND conflicting=0)'),[id,scheme,values[scheme]]]);
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND NOT (trusted=1 AND conflicting=0))'),[id,scheme]]);
 }
 statements.push([A('COALESCE((SELECT canonical_identity FROM film WHERE id=?),?)=?'),[id,'tmdb:'+t,'tmdb:'+t]]);
 statements.push([A(RETIRED_GUARD),[t]]);
 // the ledger veto (AIR-624): the same reduction the claim planner will wire, or the proof that the ledger table still does not exist
 if(plan.ledger){const guard=claimLedgerGuard(l,t);statements.push([A(guard.sql),guard.params]);}
 else statements.push([A("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='film_identity_evidence')"),[]]);
 // the dormant lid-only Film: never beside a TMDB-proved admission
 statements.push(plan.lidTable?[A('NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=?)'),[l]]:[A("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='film_lid_admission')"),[]]);
 // keep-first of the admission row (the existing d1 writer's predicates)
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE source_code=? AND film_id<>?)'),[proof.sourceCode,id]]);
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND NOT (tmdb=? AND source_code=?))'),[id,t,proof.sourceCode]]);
 // every owned attempt is still this request's pending attempt inside its window (the deadline is compared with the database clock unless a test binds an instant)
 for(const mark of marks){
  const owned=ownedAttemptCondition({origin:UNIFIED_ADMISSION_ORIGIN,operationKey:mark.operationKey,requestId:mark.requestId,attempt:mark.attempt,...(boundDeadline?{now:mark.now}:{})});
  statements.push([A(owned.sql),owned.params]);
 }
 const provenance=scheme=>stable({source:UNIFIED_ADMISSION_SOURCE,adr:'0241',proofKind:proof.kind,proofDigest:proof.proofDigest,scheme,receiptKey:UNIFIED_RECEIPT_KEY});
 statements.push(["INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET canonical_identity=COALESCE(film.canonical_identity,excluded.canonical_identity),original_title=COALESCE(film.original_title,excluded.original_title),updated_at=excluded.updated_at",[id,'tmdb:'+t,proof.title,at]]);
 for(const scheme of plan.add)statements.push(["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (?,?,?,1,0,?) ON CONFLICT(film_id,scheme,value) DO NOTHING",[id,scheme,values[scheme],provenance(scheme)]]);
 statements.push(["INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,'letterboxd_short_code',?,?) ON CONFLICT(film_id,kind,value) DO NOTHING",[id,proof.sourceCode,stable({source:UNIFIED_ADMISSION_SOURCE,receiptKey:UNIFIED_RECEIPT_KEY})]]);
 statements.push(["INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id) DO NOTHING",[id,t,proof.sourceCode,proof.proofDigest,proof.title,proof.year,UNIFIED_RECEIPT_KEY,'tmdb_'+t,at,requestId,at]]);
 // post-conditions: both claims are the target's trusted rows; each claim written HERE carries this proof's exact digest; the admission row names the pair
 for(const scheme of SINGLE_VALUED_SCHEMES)statements.push([A('EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0)'),[id,scheme,values[scheme]]]);
 for(const scheme of plan.add)statements.push([A('EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND instr(provenance_json,?)>0)'),[id,scheme,values[scheme],proof.proofDigest]]);
 statements.push([A('EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND tmdb=? AND source_code=?)'),[id,t,proof.sourceCode]]);
 if(evidence){
  statements.push(evidenceInsertStatement(evidence,{filmId:id,requestId,at}));
  // an evidence row of ANOTHER request under the same key is the existing no-op; this batch only requires that the row exists for this Film
  statements.push([A('EXISTS (SELECT 1 FROM film_identity_evidence WHERE evidence_key=? AND film_id=?)'),[evidence.evidenceKey,id]]);
 }
 statements.push([fenced.BUMP,['film',id,at]]);
 // the N-receipt applied tail (decision 7): AFTER the bump, each mark updates ITS stored pending row, matched on request id, attempt, target, planned revision and marker generation
 for(const mark of marks)statements.push(...fenced.appliedTail({requestId:mark.requestId,attempt:mark.attempt,target:mark.target,now:mark.now}));
 return statements;
}

// The fenced commit of one planned admission. `marks` are the owned receipts (one per reserved key). Throws the typed errors of the fenced writer; a lost fence, revision or assertion is retryable and rolled back whole.
export async function commitUnifiedAdmission(env,{plan,proof,at,requestId,marks,evidence=null,authority=null,boundDeadline=false}={}){
 const gate=fenced.bindLetterboxdFence(env,assertWritable(await readAuthority(env)));
 const admission=authority||await readAdmissionAuthority(env);
 if(admissionRoute(admission)!=='d1')throw admissionClosedError(admission.mode);
 const condition=d1BatchCondition(admission);
 const entities=[{kind:'film',id:plan.id,expected:plan.revision}];
 const statements=[...fenced.head(gate,entities),...unifiedStatements({plan,proof,at,requestId,admissionCondition:condition,marks,evidence,boundDeadline})];
 await fenced.commit(env,gate,statements,entities,[]);
 return {id:plan.id,revision:plan.revision+1,minted:plan.outcome==='mint',added:[...plan.add]};
}

// An attempt's own receipt, released: pending to abandoned in a batch fenced by the marker generation and matched on its request id and attempt. The upgrade rule: the held key is released, never waited on.
async function releaseReceipt(env,{requestId,attempt,now}){
 const db=database(env);
 const gate=assertWritable(await readAuthority(env));
 const statements=[...fenced.head(gate,[]),
  ["UPDATE canonical_write_receipt SET state='abandoned',error_class='admission_released',next_attempt_at=NULL,updated_at=?,settled_at=? WHERE request_id=? AND state='pending' AND attempts=?",[now,now,requestId,attempt]],
  [fenced.assertSql('changes()>=1'),[]]];
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return true;}
 catch(error){
  if(!/CHECK constraint failed/i.test(String(error?.message||error)))throw failed('film_person_unavailable',error);
  return false;
 }
}

const result=(outcome,extra={})=>({outcome,terminal:!(outcome==='wait'||outcome==='redirect'||outcome==='source_unavailable'||outcome==='deferred'||outcome==='unknown'||outcome==='failed'),...extra});
const NON_COMMIT=new Set(['conflict','refused','redirect']);

// ONE reservation under a key, with the whole operation-key protocol (reconcile, validate, reserve against the observed history). `validate` settles an applied receipt of the key against CURRENT state.
// `build` runs after the history is clear and returns {target, expectedRevision, digest, run(ctx)} to reserve, or {result} to answer without a write.
async function underKey(env,{operationKey,clock,policy,validate,build}){
 return runOperationKey(env,{origin:UNIFIED_ADMISSION_ORIGIN,operationKey,now:clock,policy},{
  validate,
  decide:async ctx=>{
   const spec=await build(ctx);
   if(spec.result)return {kind:'none',result:spec.result};
   return {kind:'reserve',request:{operation:FILM_ADMISSION_OPERATION,target:spec.target,expectedRevision:spec.expectedRevision,digest:spec.digest,source:spec.digest},
    write:{atomic:true,run:spec.run,readback:spec.readback||(async()=>null),revalidate:async()=>'stale'}};
  },
 });
}

// An applied receipt of a key is settled only while CURRENT state still shows what it admitted: the key's identity is held by a trusted claim and the admission row names it.
const settledValidator=(env,{scheme,value})=>async(applied,{currentTarget})=>{
 const db=database(env);
 const claim=await one(db,"SELECT film_id FROM film_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0",[scheme,value]);
 if(!claim)return 'historical';
 const followed=await redirectChain(db,claim.film_id);
 if(followed.id!==currentTarget.id)return 'historical';
 const row=scheme==='tmdb'
  ?await one(db,'SELECT 1 AS hit FROM film_rated_admission WHERE film_id=? AND tmdb=?',[claim.film_id,value])
  :await one(db,'SELECT 1 AS hit FROM film_rated_admission WHERE film_id=? AND source_code=?',[claim.film_id,value]);
 return row?'settled':'historical';
};

const digestOfPair=({plan,proof})=>digestOf({operation:FILM_ADMISSION_OPERATION,unified:true,content:{tmdb:proof.tmdb,lid:proof.lid,kind:proof.kind,proof:proof.proofDigest,sourceCode:proof.sourceCode,title:proof.title,year:proof.year,target:plan.id}});

// The admission of a VERIFIED PAIR: reserve `admission:lid:<lid>`, nest `admission:tmdb:<n>` (ascending order, no hold-and-wait), commit once with both receipts in the tail. -> a typed result; never throws a per-Film refusal.
//   input: {pair (verifiedPair input), evidence?: planIdentityEvidence plan, now?, policy?, boundDeadline?}
async function admitPair(env,input,state){
 const checked=verifiedPair(input.pair);
 if(!checked.ok){const error=failed('admission_not_verified');error.reason=checked.reason;throw error;}
 const proof=checked.proof;
 const clock=clockOf(input.now),policy=input.policy||RETRY_POLICY;
 const [lidKey,tmdbKey]=[keyOfScheme('lid',proof.lid),keyOfScheme('tmdb',proof.tmdb)];
 // ascending acquisition: the lower key is the outer reservation, the higher the inner one
 const [lowKey,highKey]=[lidKey,tmdbKey].sort();
 const identityOf=key=>key===lidKey?{scheme:'letterboxd',value:proof.lid}:{scheme:'tmdb',value:proof.tmdb};
 const authority=state.authority;
 let outcome=null;
 const plan=await planUnifiedAdmission(env,{tmdb:proof.tmdb,lid:proof.lid});
 if(NON_COMMIT.has(plan.outcome))return result(plan.outcome,{reason:plan.reason??null,id:plan.id??null,detail:plan.detail??null});
 if(plan.outcome==='present')return result('present',{id:plan.id});
 const digest=await digestOfPair({plan,proof});
 const target={kind:'film',id:plan.id};
 const inner=ctx1=>async ctx2=>{
  // both receipts are owned and pending: re-plan against current state (a Film that now exists becomes an attach), then ONE batch with both tails
  const fresh=await planUnifiedAdmission(env,{tmdb:proof.tmdb,lid:proof.lid});
  if(NON_COMMIT.has(fresh.outcome)||fresh.outcome==='present'||fresh.id!==plan.id||fresh.revision!==ctx2.currentRevision){
   outcome=fresh.id!==plan.id&&!NON_COMMIT.has(fresh.outcome)&&fresh.outcome!=='present'?result('deferred',{reason:'target_moved',id:fresh.id}):NON_COMMIT.has(fresh.outcome)?result(fresh.outcome,{reason:fresh.reason??null,id:fresh.id??null}):fresh.outcome==='present'?result('present',{id:fresh.id}):result('deferred',{reason:'revision_moved',id:plan.id});
   await releaseReceipt(env,{requestId:ctx2.requestId,attempt:ctx2.attempt,now:clock()});
   await releaseReceipt(env,{requestId:ctx1.requestId,attempt:ctx1.attempt,now:clock()});
   return {released:true};
  }
  const now=clock();
  const marks=[{requestId:ctx1.requestId,attempt:ctx1.attempt,now,target:ctx1.target,operationKey:lowKey},{requestId:ctx2.requestId,attempt:ctx2.attempt,now,target:ctx2.target,operationKey:highKey}];
  const committed=await commitUnifiedAdmission(env,{plan:fresh,proof,at:now,requestId:ctx2.requestId,marks,evidence:input.evidence||null,authority,boundDeadline:input.boundDeadline===true});
  outcome=result(committed.minted?'admitted':'attached',{id:committed.id,added:committed.added,requestIds:[ctx1.requestId,ctx2.requestId]});
  return {revision:committed.revision};
 };
 // the outer key
 const ran=await underKey(env,{operationKey:lowKey,clock,policy,validate:settledValidator(env,identityOf(lowKey)),build:async()=>({
  target,expectedRevision:plan.revision,digest,
  run:async ctx1=>{
   // the inner key, nested while the outer attempt is live
   const nested=await underKey(env,{operationKey:highKey,clock,policy,validate:settledValidator(env,identityOf(highKey)),build:async()=>({
    target,expectedRevision:plan.revision,digest,run:inner(ctx1)})});
   if(!outcome){
    // the inner key was live elsewhere, settled, exhausted or contended: this attempt writes nothing and RELEASES the lower key (nonblocking)
    outcome=nested.status==='wait'?result('wait',{reason:nested.reason??'in_flight',dueAt:nested.dueAt??null,key:highKey}):nested.status==='settled'?result('present',{id:nested.currentTarget?.id??null}):nested.status==='exhausted'?result('history_exhausted',{}):result('deferred',{reason:'contended'});
    await releaseReceipt(env,{requestId:ctx1.requestId,attempt:ctx1.attempt,now:clock()});
   }
   return {released:!outcome||outcome.outcome!=='admitted'&&outcome.outcome!=='attached'};
  },
 })});
 if(outcome)return outcome;
 if(ran.status==='wait')return result('wait',{reason:ran.reason??'in_flight',dueAt:ran.dueAt??null,key:lowKey});
 if(ran.status==='settled')return result('present',{id:ran.currentTarget?.id??null});
 if(ran.status==='exhausted')return result('history_exhausted',{});
 if(ran.status==='reserved'){
  const o=ran.outcome||{};
  if(o.state==='unknown')return result('unknown',{requestId:ran.requestId,errorClass:o.errorClass??null});
  if(o.state==='failed'||o.state==='abandoned')return result('failed',{requestId:ran.requestId,errorClass:o.errorClass??o.receipt?.errorClass??null});
 }
 return result('deferred',{reason:'contended'});
}

// TMDB-first: only the verified movie id is known. The attempt holds `admission:tmdb:<n>` while its bounded `acquire` learns the Letterboxd side; the lid key sorts BEFORE the held key, so the held key is released and the
// pair is admitted through the ordered path with the acquired proof kept in the attempt. `acquire` is the caller's BOUNDED source check (an authorized transport arrives with S4); it makes no call here and none is made by
// this module. `async () => {ok:true, pair:{lid,kind,proofDigest,...}, evidence?} | {ok:false, reason}`. No lid is invented: a failed or temporary acquire is `source_unavailable` and nothing is written.
async function admitTmdbFirst(env,input,state){
 const t=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
 if(typeof t!=='string'||!TMDB.test(t))throw failed('film_person_invalid');
 if(typeof input.acquire!=='function')throw failed('film_person_invalid');
 const clock=clockOf(input.now),policy=input.policy||RETRY_POLICY;
 const plan0=await planUnifiedAdmission(env,{tmdb:t});
 if(NON_COMMIT.has(plan0.outcome))return result(plan0.outcome,{reason:plan0.reason??null,id:plan0.id??null});
 // An owner that already holds the lid answers from D1: no external work is needed once the pair is known (decision 7: no avoidable duplicate upstream work).
 if(plan0.heldLid)return result('present',{id:plan0.id,fromD1:true});
 const key=keyOfScheme('tmdb',t);
 const digest=await digestOf({operation:FILM_ADMISSION_OPERATION,unified:true,phase:'hold',tmdb:t,target:plan0.id});
 let acquired=null,outcome=null;
 const ran=await underKey(env,{operationKey:key,clock,policy,validate:settledValidator(env,{scheme:'tmdb',value:t}),build:async()=>({
  target:{kind:'film',id:plan0.id},expectedRevision:plan0.revision,digest,
  run:async ctx=>{
   let got;
   try{got=await input.acquire();}
   catch(error){await releaseReceipt(env,{requestId:ctx.requestId,attempt:ctx.attempt,now:clock()});throw error;}
   // the hold ends here whatever the answer: the held (higher) key is released before any lower key is reserved
   await releaseReceipt(env,{requestId:ctx.requestId,attempt:ctx.attempt,now:clock()});
   if(!got||got.ok!==true){outcome=result('source_unavailable',{reason:got?.reason??'source_unavailable',detail:got??null});return {released:true};}
   acquired=got;
   return {released:true};
  },
 })});
 if(outcome)return outcome;
 if(ran.status==='wait')return result('wait',{reason:ran.reason??'in_flight',dueAt:ran.dueAt??null,key});
 if(ran.status==='settled')return result('present',{id:ran.currentTarget?.id??null});
 if(ran.status==='exhausted')return result('history_exhausted',{});
 if(!acquired){
  if(ran.status==='reserved'){const o=ran.outcome||{};return result(o.state==='unknown'?'unknown':'failed',{requestId:ran.requestId,errorClass:o.errorClass??null});}
  return result('deferred',{reason:'contended'});
 }
 const pair={...acquired.pair,tmdb:t};
 const verified=verifiedPair(pair);
 if(!verified.ok)return result('conflict',{reason:'acquired_proof_'+verified.reason});
 return {...(await admitPair(env,{...input,pair,evidence:acquired.evidence??input.evidence??null},state)),upgraded:true,pendingEvidence:acquired.evidence??null};
}

// The coordinator entry. input: EITHER {pair, evidence?} (both identities verified: the LID-first page check, or a later upgrade) OR {tmdb, acquire} (TMDB-first). `now`, `policy` as for the receipts.
// -> {outcome:'admitted'|'attached'|'present'|'conflict'|'refused'|'wait'|'redirect'|'source_unavailable'|'deferred'|'unknown'|'failed'|'history_exhausted', terminal, ...}. A per-Film refusal is an outcome; the
// marker, the fence and the database are thrown (SYSTEMIC) and stop a pass. A lost race re-reads and re-plans in a NEW reservation, at most ROUNDS times.
export async function admitUnified(env,input={}){
 const authority=await readAdmissionAuthority(env);
 if(admissionRoute(authority)!=='d1')throw admissionClosedError(authority.mode);
 const state={authority};
 let last=null;
 for(let round=0;round<ROUNDS;round++){
  try{
   last=input.pair?await admitPair(env,input,state):await admitTmdbFirst(env,input,state);
  }catch(error){
   if(error?.code==='film_person_precondition'||error?.code==='film_person_revision_conflict'){last=result('deferred',{reason:error.code});state.authority=await readAdmissionAuthority(env);continue;}
   if(error?.code==='admission_not_verified')return result('refused',{reason:error.reason??'not_verified'});
   if(error?.code==='identity_collision')return result('conflict',{reason:'identity_collision'});
   if(error?.code==='film_person_redirect')return result('redirect',{});
   throw error;
  }
  // a Film or revision that moved between the plan and the reservation is re-read and re-planned in a NEW reservation
  if(last.outcome==='deferred'&&(last.reason==='target_moved'||last.reason==='revision_moved')){state.authority=await readAdmissionAuthority(env);continue;}
  return last;
 }
 return last||result('deferred',{reason:'contended'});
}

// A bounded pass over independent items (at most BATCH_ITEM_CAP): one Film's typed refusal never blocks the others (ADR 0228, AIR-711); a systemic failure (the marker, the fence, the database) stops the pass and is
// reported, with every later item untouched. -> {results:[{index, ...outcome}], stopped:null|{index, code}}
export async function admitUnifiedEach(env,items,options={}){
 if(!Array.isArray(items)||items.length>BATCH_ITEM_CAP)throw failed('film_person_bounded');
 const results=[];
 for(let index=0;index<items.length;index++){
  try{results.push({index,...await admitUnified(env,{...options,...items[index]})});}
  catch(error){
   const code=String(error?.code||'unclassified');
   if(SYSTEMIC.has(code))return {results,stopped:{index,code}};
   results.push({index,...result('failed',{errorClass:code})});
  }
 }
 return {results,stopped:null};
}
