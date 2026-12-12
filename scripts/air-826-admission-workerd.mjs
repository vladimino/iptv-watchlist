// AIR-826 provider proof (offline, no production operation): the REAL unified admission commit (`admitUnified` -> `commitUnifiedAdmission` -> `fenced.commit` -> `DB.batch`)
// on a disposable local workerd D1 (Miniflare) built from the current migration chain, with synthetic equivalents of the two retained pairs.
//   node scripts/air-826-admission-workerd.mjs [--history N]     (N failed attempts of the legacy shape per pair before the fixed run; default 105)
// Cases: (1) LEGACY guard shape (the veto asserted inside the fence wrapper, the pre-fix statement) fails the whole batch on D1 and leaves abandoned receipts and nothing else;
// (2) the shipped statement admits both pairs after that history: Film + external ids, claim/evidence, both applied receipts; (3) a conflicting ledger row landing after
// the plan is refused by the in-batch veto (typed `ledger_refuted`) and rolls the batch back; (4) a moved authority fence rolls it back; a rolled-back batch leaves no Film, claim or applied receipt. Prints aggregate counts only.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {admitUnified} from '../src/film-admission-unified.js';
import {claimLedgerGuard} from '../src/claim-ledger-veto.js';
const history=Number(process.argv[process.argv.indexOf('--history')+1])||105;
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-826-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const baseline=path.join(work,'base.sqlite');
sqlite(baseline,fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort().map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',T0='2026-11-11T09:00:00.000Z';
sqlite(baseline,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T0+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T0+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z'");
const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-826'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));
fs.copyFileSync(baseline,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');
// A DB view whose batch can rewrite the veto statement to the legacy wrapped shape, or act once just before the commit batch (a ledger row or a moved fence landing after the plan).
let mode={legacy:false,before:null};
const DB={};
const meta=new WeakMap();
DB.prepare=sql=>{const p=RAW.prepare(sql);return new Proxy(p,{get:(t,k)=>k==='bind'?(...params)=>{const st=t.bind(...params);meta.set(st,{sql,params});return st;}:(typeof t[k]==='function'?t[k].bind(t):t[k])});};
DB.batch=async list=>{
 if(mode.before){const f=mode.before;mode.before=null;await f();}
 return RAW.batch(list.map(st=>{
  const m=meta.get(st);
  if(mode.legacy&&m&&m.sql.startsWith('WITH RECURSIVE')&&m.sql.includes('INSERT INTO film_person_cas')){
   const g=claimLedgerGuard(...m.params);
   return RAW.prepare("INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ("+g.sql+") THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok").bind(...g.params);
  }
  return st;
 }));
};
const sha=c=>c.repeat(64);
const count=async sql=>(await RAW.prepare(sql).first())?.n;
const readback=async (lid,tmdb)=>({
 filmRows:await count("SELECT count(*) n FROM film_external_id WHERE scheme='tmdb' AND value='"+tmdb+"'"),
 evidence:await count("SELECT count(*) n FROM film_identity_evidence WHERE subject_value='"+lid+"' AND polarity='asserts'"),
 receiptsApplied:await count("SELECT count(*) n FROM canonical_write_receipt WHERE (operation_key LIKE '%"+lid+"%' OR operation_key LIKE '%"+tmdb+"%') AND state='applied'"),
 receiptsNotApplied:await count("SELECT count(*) n FROM canonical_write_receipt WHERE (operation_key LIKE '%"+lid+"%' OR operation_key LIKE '%"+tmdb+"%') AND state<>'applied'")});
const pairs=[['6rz4','216527'],['2m3u','73358']];
const input=async (lid,tmdb,tag='e')=>({pair:{lid,tmdb,kind:'page_check',proofDigest:sha(tag),title:'Synthetic '+lid,year:2010},evidence:await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route:'watchlist_admission',method:'page_check',sourceRoot:sha(tag),sourceRef:'check:'+lid,observedAt:'2026-11-25T11:59:00.000Z'})});
const quiet=async f=>{const orig=console.log;console.log=()=>{};try{return await f();}finally{console.log=orig;}};
let clock=Date.parse('2026-12-01T00:00:00Z');const tick=()=>new Date(clock+=86400000).toISOString();
const run=async (lid,tmdb,tag)=>{try{const o=await quiet(async()=>admitUnified({DB},{...await input(lid,tmdb,tag),now:tick}));return {outcome:o.outcome,reason:o.reason??null};}catch(e){return {thrown:e.code||'error',cause:String(e.cause?.message||e.message).slice(0,80)};}};
const report={history,legacy:{},fixed:{},lateLedger:{},staleFence:{}};
// (1) legacy shape fails, `history` times per pair
mode.legacy=true;
for(const [lid,tmdb] of pairs){let last;for(let i=0;i<history;i++)last=await run(lid,tmdb);report.legacy[lid]={last,...await readback(lid,tmdb)};}
mode.legacy=false;
// (2) the shipped statement admits both pairs
for(const [lid,tmdb] of pairs)report.fixed[lid]={run:await run(lid,tmdb),...await readback(lid,tmdb)};
// (3) a conflicting ledger row after the plan, and (4) a moved fence, on a fresh pair: the batch rolls back whole
const roll=async (name,lid,tmdb,before)=>{mode.before=before;report[name]={run:await run(lid,tmdb,'b'),...await readback(lid,tmdb)};};
await roll('lateLedger','7aa1','900001',async()=>{await RAW.prepare("INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(sha('c'),'film:tmdb:900001','letterboxd_lid','7aa1','same_work','tmdb_movie','900001','refutes','ratings_diary','page_check',sha('c'),'2026-12-02T00:00:00.000Z','live','req-late','2026-12-02T00:00:00.000Z').run();});
await roll('staleFence','7bb2','900002',async()=>{await RAW.prepare("UPDATE film_person_authority SET generation=generation+1 WHERE id=1").run();});
console.log(JSON.stringify(report,null,1));
await mf.dispose();
const bad=[];
if(!Object.values(report.legacy).every(v=>v.last.thrown==='film_person_unavailable'&&v.filmRows===0&&v.receiptsApplied===0&&v.receiptsNotApplied>=1))bad.push('legacy');
if(!Object.values(report.fixed).every(v=>v.run.outcome==='admitted'&&v.filmRows>=1&&v.evidence>=1&&v.receiptsApplied===2))bad.push('fixed');
for(const k of ['lateLedger','staleFence'])if(!((report[k].run.thrown||report[k].run.reason==='ledger_refuted')&&report[k].filmRows===0&&report[k].evidence===0&&report[k].receiptsApplied===0))bad.push(k);
if(bad.length){console.error('FAILED: '+bad.join(', '));process.exit(1);}
