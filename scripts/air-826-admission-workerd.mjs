// AIR-826 provider proof (offline, no production operation): the REAL unified admission commit (`admitUnified` -> `commitUnifiedAdmission` -> `fenced.commit` -> `DB.batch`)
// on a disposable local workerd D1 (Miniflare) built from the current migration chain, with synthetic equivalents of the two retained pairs.
//   node scripts/air-826-admission-workerd.mjs [--history N]     (N failed attempts of the legacy shape per pair before the fixed run; default 105)
// Cases: see the evidence file. Negative cases inject ONLY on the commit batch, after both reservations exist; every refusal is asserted by its specific error and exact effects.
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
// The DB the code under test sees: a thin view of the workerd binding. It records each prepared statement so that (a) the LEGACY mode can rewrite the veto statement of the commit batch to the
// pre-fix wrapped shape, and (b) an injection can run ONCE, only on the commit batch (the batch that inserts the Film row, as `commitStatement` in tests/film-admission-unified.mjs), never on a reservation batch.
const meta=new WeakMap();
const state={legacy:false,inject:null,injected:0,commitBatches:0,lastBatchError:null,preInjection:null};
const isCommit=list=>list.some(st=>/^\s*INSERT\s+INTO\s+film\s\(/i.test(meta.get(st)?.sql||''));
const DB={
 prepare:sql=>{const p=RAW.prepare(sql);return new Proxy(p,{get:(t,k)=>k==='bind'?(...params)=>{const st=t.bind(...params);meta.set(st,{sql,params});return st;}:(typeof t[k]==='function'?t[k].bind(t):t[k])});},
 async batch(list){
  const commit=isCommit(list);
  if(commit){state.commitBatches++;if(state.inject){const f=state.inject;state.inject=null;state.preInjection=await receiptStates();await f();state.injected++;}}
  const out=list.map(st=>{const m=meta.get(st);
   if(state.legacy&&m&&m.sql.startsWith('WITH RECURSIVE')&&m.sql.includes('INSERT INTO film_person_cas')){
    const g=claimLedgerGuard(...m.params);
    return RAW.prepare("INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ("+g.sql+") THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok").bind(...g.params);}
   return st;});
  try{return await RAW.batch(out);}catch(e){if(commit)state.lastBatchError=String(e.message);throw e;}
 }};
const sha=c=>c.repeat(64);
const count=async sql=>(await RAW.prepare(sql).first())?.n;
async function receiptStates(){const o={};for(const r of (await RAW.prepare("SELECT state,count(*) n FROM canonical_write_receipt GROUP BY state").all()).results)o[r.state]=r.n;return o;}
// Aggregate readback of every table the unified commit touches (counts only, no ids).
const TABLES=['film','film_external_id','film_alias','film_rated_admission','film_identity_evidence','film_search_term','canonical_revision','enrichment_signal'];
async function snap(){const o={};for(const t of TABLES)o[t]=await count('SELECT count(*) n FROM '+t);o.trustedExternalIds=await count('SELECT count(*) n FROM film_external_id WHERE trusted=1 AND conflicting=0');o.receipts=await receiptStates();return o;}
const diff=(a,b)=>{const d={};for(const k of Object.keys(b)){if(k==='receipts'){const r={};for(const s of new Set([...Object.keys(a.receipts),...Object.keys(b.receipts)])){const x=(b.receipts[s]||0)-(a.receipts[s]||0);if(x)r[s]=x;}d.receipts=r;}else if(b[k]!==a[k])d[k]=b[k]-a[k];}return d;};
const pairs=[['6rz4','216527'],['2m3u','73358']];
const input=async (lid,tmdb,tag='e')=>({pair:{lid,tmdb,kind:'page_check',proofDigest:sha(tag),title:'Synthetic '+lid,year:2010},evidence:await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route:'watchlist_admission',method:'page_check',sourceRoot:sha(tag),sourceRef:'check:'+lid,observedAt:'2026-11-25T11:59:00.000Z'})});
const quiet=async f=>{const orig=console.log;console.log=()=>{};try{return await f();}finally{console.log=orig;}};
let clock=Date.parse('2026-12-01T00:00:00Z');const tick=()=>new Date(clock+=86400000).toISOString();
const run=async (lid,tmdb,tag)=>{state.lastBatchError=null;try{const o=await quiet(async()=>admitUnified({DB},{...await input(lid,tmdb,tag),now:tick}));return {outcome:o.outcome,reason:o.reason??null};}catch(e){return {thrown:e.code||'error'};}};
const report={intentionalLegacyAttemptsPerPair:history,legacy:{},fixed:{},lateLedger:{},movedFence:{}};
// (1) legacy shape: the exact depth error on the commit batch, every attempt; retained receipts counted, not assumed.
state.legacy=true;
for(const [lid,tmdb] of pairs){let last,errors=new Set(),before=await snap();for(let i=0;i<history;i++){last=await run(lid,tmdb);errors.add(state.lastBatchError);}
 report.legacy[lid]={last,batchErrors:[...errors],effects:diff(before,await snap())};}
report.legacy.commitBatches=state.commitBatches;
state.legacy=false;
for(const [lid,tmdb] of pairs){const before=await snap();const r=await run(lid,tmdb);report.fixed[lid]={run:r,effects:diff(before,await snap())};}
// (3)/(4) injection ONLY on the commit batch, after both reservations exist and after the fresh plan: a conflicting ledger row, then a moved authority fence (d1/open -> d1/held, an allowed transition).
const injectCase=async (name,lid,tmdb,inject,restore)=>{
 const before=await snap();state.inject=inject;state.injected=0;state.preInjection=null;const c0=state.commitBatches;
 const r=await run(lid,tmdb,'b');if(restore)await restore();
 report[name]={run:r,hookRanOnceOnCommitBatch:state.injected===1&&state.commitBatches===c0+1,pendingReservationsBeforeInjection:state.preInjection?.pending??0,batchError:state.lastBatchError?.slice(0,120)??null,effects:diff(before,await snap())};};
await injectCase('lateLedger','7aa1','900001',async()=>{await RAW.prepare("INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(sha('c'),'film:tmdb:900001','letterboxd_lid','7aa1','same_work','tmdb_movie','900001','refutes','ratings_diary','page_check',sha('c'),'2026-12-02T00:00:00.000Z','live','req-late','2026-12-02T00:00:00.000Z').run();});
await injectCase('movedFence','7bb2','900002',async()=>{await RAW.prepare("UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1").run();},async()=>{await RAW.prepare("UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1").run();});
console.log(JSON.stringify(report,null,1));
await mf.dispose();
// Assertions: specific errors and exact effects, not "any thrown error".
const bad=[];const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const DEPTH='Expression tree is too large (maximum depth 100)';
for(const [lid] of pairs){const l=report.legacy[lid];
 if(!(l.last.thrown==='film_person_unavailable'&&l.batchErrors.length===1&&l.batchErrors[0].includes(DEPTH)))bad.push('legacy error '+lid);
 if(!(eq(Object.keys(l.effects),['receipts'])&&!l.effects.receipts.applied&&Object.values(l.effects.receipts).reduce((x,y)=>x+y,0)>=history))bad.push('legacy effects '+lid);}
for(const [lid] of pairs){const f=report.fixed[lid];
 // one Film, two trusted external ids on it (tmdb + letterboxd), one rated-admission row, one asserting evidence row, search terms, a revision row, both receipts applied, the signal trigger fired.
 const e=f.effects;
 if(!(f.run.outcome==='admitted'&&e.film===1&&e.film_external_id===2&&e.trustedExternalIds===2&&e.film_rated_admission===1&&e.film_identity_evidence===1&&e.canonical_revision===1&&e.film_search_term>=1&&e.enrichment_signal>=1&&e.receipts.applied===2))bad.push('fixed effects '+lid+' '+JSON.stringify(e));}
{const l=report.lateLedger;
 if(!(l.hookRanOnceOnCommitBatch&&l.pendingReservationsBeforeInjection>=2&&l.run.outcome==='conflict'&&l.run.reason==='ledger_refuted'&&/CHECK constraint failed/.test(l.batchError||'')))bad.push('lateLedger refusal');
 // only the deliberate injection (one evidence row) and the permitted receipt settlement remain
 if(!(eq(Object.keys(l.effects).sort(),['film_identity_evidence','receipts'])&&l.effects.film_identity_evidence===1&&!l.effects.receipts.applied))bad.push('lateLedger leaked effects '+JSON.stringify(l.effects));}
{const l=report.movedFence;
 if(!(l.hookRanOnceOnCommitBatch&&l.pendingReservationsBeforeInjection>=2&&/CHECK constraint failed/.test(l.batchError||'')))bad.push('movedFence refusal');
 if(!(eq(Object.keys(l.effects),['receipts'])&&!l.effects.receipts.applied))bad.push('movedFence leaked effects '+JSON.stringify(l.effects));}
if(bad.length){console.error('FAILED: '+bad.join('; '));process.exit(1);}
console.error('air-826 workerd proof: ok');
