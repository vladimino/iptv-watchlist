#!/usr/bin/env node
// AIR-996 (ADR 0274): the one-off owner-run operator that writes the trusted `letterboxd` claim of the nine pairs that only the frozen link index names. Runbook: docs/runbooks/letterboxd-claim-backfill.md.
//
// The proof rule `frozen_index_pair_v1`, per pair: Stage A is open at its flip generation; `letterboxd:<lid>` and `tmdb:<n>` name one record in `letterboxd/facts/links.json`, no other alias names it, and that
// record links both ids; the movie has exactly one trusted Film and that Film holds no other Letterboxd id (the Film side of ADR 0184); the identity ledger does not veto the pair; no admission row of another
// Film or another code contradicts it. It is not a general rule: the cohort is pinned by digest, and no runtime path calls it.
//
// dry_run is the default and writes nothing. `--apply --confirm-go --request-id <id>` writes through the existing claim writer (receipt, fenced batch that re-asserts the documents, the Film and the stage, readback), one pair after
// another, and stops at the first pair that is not proved afterwards: no retry. Outputs carry counts and reasons, never an id.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {LETTERBOXD_CLAIM_ORIGIN,proveFilmSide} from '../src/canonical-letterboxd-claim.js';
import {applyFilmExternalIds} from '../src/canonical-film-external-ids-producer.js';
import {readAcceptedPairDecision} from '../src/claim-ledger-veto.js';
import {database,readAuthority} from '../src/film-person-authority.js';
import {HistoricalStop,parseAllowlist,readAllowlistFile,openProductionBinding,writeStateOf} from './letterboxd-claim-historical-production.mjs';

export const COHORT_DIGEST='58ad308c94c8c3ff1d4cc2455a47ff45ea3803e597449d71b91a86ce353983ea';
export const RULE='frozen_index_pair_v1';
const LINKS='letterboxd/facts/links.json';
const RECORD=key=>'letterboxd/facts/films/'+key+'.json';
export const digestOf=pairs=>crypto.createHash('sha256').update(pairs.map(pair=>pair.lid+':'+pair.tmdb).sort().join('\n')).digest('hex');

async function document(db,key){
 const rows=(await db.prepare('SELECT part,body,etag FROM ratings_document WHERE key=? ORDER BY part').bind(key).all()).results||[];
 if(!rows.length)return null;
 return {value:JSON.parse(rows.map(row=>row.body).join('')),etag:rows[0].etag};
}
const etagGuard=(key,etag)=>({sql:'(SELECT COUNT(*) FROM ratings_document WHERE key=? AND part=0 AND etag=?)=1',params:[key,etag]});

// -> {verdict:'pass'|'refused', reason, filmId?, already?, guards?}. Read only.
export async function proveFrozenPair(env,{lid,tmdb}){
 const db=database(env),refused=reason=>({verdict:'refused',reason});
 if((await readAuthority(env)).state!=='open')return refused('film_person_not_open');
 const stage=await db.prepare("SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage=?").bind('A').first();
 if(!stage||stage.flip==null||stage.state!=='open'||Number(stage.generation)!==Number(stage.flip))return refused('stage_a_not_open');
 const links=await document(db,LINKS);
 if(!links)return refused('link_index_absent');
 const key=links.value['letterboxd:'+lid];
 if(!key||links.value['tmdb:'+tmdb]!==key)return refused('pair_not_in_index');
 if(Object.entries(links.value).some(([alias,other])=>other===key&&alias!=='letterboxd:'+lid&&alias!=='tmdb:'+tmdb))return refused('index_pair_ambiguous');
 const record=await document(db,RECORD(key));
 if(!record||record.value.redirectTo||record.value.migrating||record.value.factKey!==key||String(record.value.links?.letterboxd)!==lid||String(record.value.links?.tmdb)!==tmdb)return refused('record_disagrees');
 // An inferred link is never claim proof (ADR 0241 decision 4, ADR 0255): the marks the ADR 0184 planner refuses refuse here too.
 if(record.value.identity!=null||record.value.inferredPairs!=null)return refused('link_inferred');
 const side=await proveFilmSide(db,lid,tmdb);
 if(side.refusal)return refused(side.refusal.reason);
 const veto=(await readAcceptedPairDecision(db,{lid,tmdb})).identityVeto;
 if(veto)return refused(veto.reason);
 const admissions={sql:'NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE (source_code=? AND film_id<>?) OR (film_id=? AND source_code<>?))',params:[lid,lid,side.owner,side.owner,lid]};
 if(!await db.prepare('SELECT 1 AS ok WHERE '+admissions.sql).bind(...admissions.params).first())return refused('admission_witness');
 if(side.lids.length)return {verdict:'pass',reason:'already',filmId:side.owner,already:true};
 const guards=[...side.guards,admissions,etagGuard(LINKS,links.etag),etagGuard(RECORD(key),record.etag),
  {sql:"EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND state='open' AND generation=? AND flip_generation=?)",params:[Number(stage.generation),Number(stage.generation)]}];
 return {verdict:'pass',reason:'proved',filmId:side.owner,already:false,guards};
}

const claimInput=(pair,proof,at)=>({id:proof.filmId,at,schemes:['letterboxd'],addOnly:true,guards:proof.guards,
 externalIds:[{scheme:'letterboxd',value:pair.lid,trusted:true,conflicting:false,provenance:{source:RULE,tmdb:pair.tmdb,adr:'0274'}}]});

async function inspect(env,pairs){
 const proofs=[];
 for(const pair of pairs)proofs.push(await proveFrozenPair(env,pair));
 const reasons={};
 for(const proof of proofs)reasons[proof.reason]=(reasons[proof.reason]||0)+1;
 return {proofs,counts:{pairs:pairs.length,reasons},eligible:proofs.every(proof=>proof.verdict==='pass')};
}

export async function run(env,pairs,{apply=false,requestId,now=()=>new Date().toISOString(),digest=COHORT_DIGEST}={}){
 if(digestOf(pairs)!==digest)return {mode:apply?'apply':'dry_run',outcome:'refused',reason:'cohort_digest_mismatch',written:0};
 const before=await inspect(env,pairs);
 if(!apply)return {mode:'dry_run',sideEffects:'none',decision:before.eligible?'eligible':'unsafe',counts:before.counts};
 if(!before.eligible)return {mode:'apply',outcome:'refused',reason:'unsafe',counts:before.counts,written:0};
 const done={written:0,already:0};
 try{
  for(const [index,pair] of pairs.entries()){
   const proof=index?await proveFrozenPair(env,pair):before.proofs[index];
   const stop=reason=>({mode:'apply',outcome:done.written?'partial':'refused',reason,counts:before.counts,...done});
   if(proof.verdict!=='pass')return stop(proof.reason);
   if(proof.already){done.already++;continue;}
   // A receipt retry proves the pair again; a source that no longer proves the same Film ends the receipt, never a write from a stale proof.
   const replan=async()=>{const fresh=await proveFrozenPair(env,pair);return fresh.verdict==='pass'&&!fresh.already&&fresh.filmId===proof.filmId?claimInput(pair,fresh,now()):null;};
   const outcome=await applyFilmExternalIds(env,{origin:LETTERBOXD_CLAIM_ORIGIN,event:requestId,input:claimInput(pair,proof,now()),replan,now,noReplay:true});
   const back=await proveFrozenPair(env,pair);
   if(!(back.verdict==='pass'&&back.already&&back.filmId===proof.filmId))return stop('readback_missing_claim:'+outcome.state);
   done.written++;
  }
 }catch(error){error.progress={...done};throw error;}
 return {mode:'apply',outcome:'complete',counts:before.counts,...done};
}

export async function main({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,print=text=>process.stdout.write(text+'\n'),openBinding=openProductionBinding,readFile=readAllowlistFile,digest}={}){
 const args=argv.slice(2),value=name=>{const at=args.indexOf(name);return at<0?undefined:args[at+1];};
 const apply=args.includes('--apply'),requestId=value('--request-id');
 let pairs,ctx=null;
 try{
  if(apply&&(!args.includes('--confirm-go')||!/^[A-Za-z0-9_-]{8,64}$/.test(requestId||'')))throw new HistoricalStop('confirm_go_and_request_id_required');
  if(!value('--allowlist'))throw new HistoricalStop('allowlist_required');
  pairs=parseAllowlist(readFile(value('--allowlist')));
 }catch(error){print(JSON.stringify({error:error instanceof HistoricalStop?error.reason:'invalid_input'}));return 2;}
 try{
  const opened=await openBinding(env,fetchImpl);ctx=opened.ctx;
  const out=await run({DB:opened.binding},pairs,{apply,requestId,...(digest?{digest}:{})});
  // Anything that reached the database (a claim or only a receipt) is never reported as `refused`, which means nothing was written.
  if(apply){out.writeState=writeStateOf(ctx);if(out.outcome==='refused'&&out.writeState!=='none')out.outcome='partial';}
  print(JSON.stringify(out,null,1));
  if(apply&&writeStateOf(ctx)==='unknown')return 5;
  return out.mode==='dry_run'&&!out.outcome?0:out.outcome==='complete'?0:out.outcome==='refused'?3:4;
 }catch(error){
  const state=writeStateOf(ctx);
  print(JSON.stringify({error:/^[a-z0-9_]{1,80}$/.test(error?.code||'')?error.code:'failed',writeState:state,...(error?.progress||{}),next:state==='none'?null:'run dry_run to read back; never repeat apply'}));
  return state==='none'?1:state==='unknown'?5:4;
 }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().then(code=>{process.exitCode=code;});
