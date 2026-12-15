// AIR-950: offline S9 classifier, real migration indexes, keyset pages, repeatability. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {claimProvenanceOf} from '../src/historical-inferred-claim.js';
import {spawnSync} from 'node:child_process';
import {ALIAS_COUNT_SQL,ALIAS_PAGE_SQL,ALIAS_RANGE_COUNT_SQL,ALIAS_SHORT_COUNT_SQL,BODY_ALIAS_SQL,BODY_CLAIMS_SQL,BODY_PAGE_PROBE_LIMIT,BODY_PAGE_ROW_CAP,BODY_TIME_STOP_MS,CLAIMS_COUNT_SQL,CLAIMS_PAGE_SQL,FILM_COUNT_SQL,FILM_PAGE_SQL,FILM_ROW_STOP,INDEXES_PRESENT_SQL,LOOKUP_PROBE_LIMIT,PREFLIGHT_BOOKMARK_GET,PREFLIGHT_DATABASE_ID,PREFLIGHT_ROWS_READ_STOP,REDIRECT_COUNT_SQL,REDIRECT_KEYSET_SQL,REDIRECT_PAGE_SQL,REQUIRED_INDEXES,VALUE_LOOKUP_SQL,acceptLookup,aggregate,bodyObserve,bodyPassPlan,classifyCorpus,classifyFilm,comparePasses,corpusLookups,estimateCost,indexSetDecision,preflightPlan,preflightWalk,privateDigest,reconcilePages} from '../src/film-admission-historical-reconcile.js';

const envelope=preflightPlan();
assert.equal(envelope.databaseId,PREFLIGHT_DATABASE_ID);
assert.equal(envelope.databaseName,'iptv');
assert.equal(envelope.statementCap,2);
assert.equal(envelope.metadataGetCap,2);
assert.equal(envelope.bodyRead,false);
assert.equal(envelope.bookmarkPinsSql,false);
assert.equal(envelope.restore,false);
assert.equal(envelope.retries,0);
assert.equal(envelope.rowsReadStopKind,'post_statement_accounting');
assert.equal(envelope.rowsReadStop,PREFLIGHT_ROWS_READ_STOP);
assert.deepEqual(envelope.metadataGets.map(item=>item.method),['GET','GET']);
assert.equal(envelope.metadataGets[1].path,PREFLIGHT_BOOKMARK_GET);
assert.equal(envelope.query.method,'POST');
assert.deepEqual(envelope.statements.map(item=>item.kind),['indexes','count']);
assert.equal(envelope.statements[0].sql,INDEXES_PRESENT_SQL);
assert.deepEqual(envelope.statements[0].names,[...REQUIRED_INDEXES]);
assert.equal(envelope.statements[1].sql,FILM_COUNT_SQL);
assert.equal(envelope.statements.some(item=>item.sql.includes('film_external_id')||item.sql.includes('film_alias')),false);
assert.equal(indexSetDecision([...REQUIRED_INDEXES]),null);
assert.equal(indexSetDecision(REQUIRED_INDEXES.slice(0,4)),'missing_index');
assert.equal(indexSetDecision([...REQUIRED_INDEXES,REQUIRED_INDEXES[0]]),'duplicate_index');
assert.equal(indexSetDecision([...REQUIRED_INDEXES.slice(0,4),'other_index']),'wrong_index_set');

const database={kind:'database',success:true,uuid:PREFLIGHT_DATABASE_ID,name:'iptv',observedAt:'2026-12-15T16:10:00.000Z'};
const bookmark={kind:'bookmark',success:true,bookmark:'00000001-0000-0000-0000-000000000000',observedAt:'2026-12-15T16:10:01.000Z'};
const indexes={kind:'indexes',success:true,names:[...REQUIRED_INDEXES],rowsRead:40,rowsWritten:0,attempts:1,observedAt:'2026-12-15T16:10:02.000Z'};
const count={kind:'count',success:true,filmCount:406,rowsRead:406,rowsWritten:0,attempts:1,observedAt:'2026-12-15T16:10:03.000Z'};
const ready=[database,bookmark,indexes];
assert.equal(preflightWalk(ready).sendNext,'count');
assert.equal(preflightWalk(ready).decision,null);
const done=preflightWalk([...ready,count]);
assert.equal(done.decision,'continue');
assert.equal(done.sendNext,null);
assert.equal(done.sqlSubmissions,2);
assert.equal(done.metadataGets,2);
assert.equal(done.rowsRead,446);
assert.equal(done.rowsWritten,0);
assert.equal(done.attempts,2);
assert.equal(done.startedAt,database.observedAt);
assert.equal(done.endedAt,count.observedAt);
assert.equal(done.timestampsComplete,true);
assert.equal(done.bookmark,bookmark.bookmark);
const omittedAttempts=preflightWalk([...ready.slice(0,2),{...indexes,attempts:undefined},count]);
assert.equal(omittedAttempts.decision,'continue');
assert.equal(omittedAttempts.attempts,null);
assert.notEqual(omittedAttempts.attempts,0);
assert.equal(preflightWalk([{...database,uuid:'other'}]).decision,'identity_mismatch');
assert.equal(preflightWalk([{...database,uuid:'other'}]).sqlSubmissions,0);
assert.equal(preflightWalk([database,{kind:'bookmark',success:true,bookmark:''}]).decision,'bookmark_unreadable');
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,names:REQUIRED_INDEXES.slice(0,4)}]).decision,'missing_index');
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,names:REQUIRED_INDEXES.slice(0,4)}]).sendNext,null);
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,names:[...REQUIRED_INDEXES,REQUIRED_INDEXES[0]]}]).decision,'duplicate_index');
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,names:[...REQUIRED_INDEXES.slice(0,4),'other_index']}]).decision,'wrong_index_set');
const missingRead=preflightWalk([...ready.slice(0,2),{...indexes,rowsRead:null}]);
assert.equal(missingRead.decision,'accounting_unknown');
assert.equal(missingRead.sendNext,null);
assert.equal(missingRead.rowsRead,null);
assert.equal(missingRead.rowsWritten,0);
assert.equal(missingRead.sqlSubmissions,1);
const missingCount=preflightWalk([...ready,{...count,filmCount:null,rowsRead:1}]);
assert.equal(missingCount.decision,'count_unreadable');
assert.equal(missingCount.sendNext,null);
assert.equal(missingCount.rowsRead,41);
assert.equal(missingCount.filmCount,null);
const wrote=preflightWalk([...ready,{...count,rowsWritten:1}]);
assert.equal(wrote.decision,'rows_written');
assert.equal(wrote.sendNext,null);
assert.equal(wrote.rowsWritten,1);
assert.equal(wrote.rowsRead,446);
const badNames=preflightWalk([...ready.slice(0,2),{...indexes,names:'sqlite_autoindex_film_1'}]);
assert.equal(badNames.decision,'index_set_unreadable');
assert.equal(badNames.sendNext,null);
assert.equal(badNames.rowsRead,40);
assert.equal(badNames.rowsWritten,0);
assert.equal(preflightWalk([...ready,{...count,filmCount:FILM_ROW_STOP+1,rowsRead:1}]).decision,'film_row_stop');
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,rowsRead:PREFLIGHT_ROWS_READ_STOP+1}]).decision,'rows_read_stop');
assert.equal(preflightWalk([...ready.slice(0,2),{...indexes,rowsRead:PREFLIGHT_ROWS_READ_STOP+1}]).sqlSubmissions,1);

const measured=bodyPassPlan({filmCount:15522,redirectCount:0});
assert.equal(measured.ok,true);
assert.equal(measured.bodyRead,false);
assert.equal(measured.pages,78);
assert.equal(measured.lastPageRows,122);
assert.equal(measured.terminalFilmPages,0);
assert.equal(measured.filmPageStatements,312);
assert.equal(measured.redirectPages,1);
assert.equal(measured.statementsPerPass,318);
assert.equal(measured.statementCap,636);
assert.equal(measured.valueLookupStatements,0);
assert.equal(measured.pageProbeLimit,BODY_PAGE_PROBE_LIMIT);
assert.equal(measured.countStatements,5);
assert.equal(measured.rowsReadStop,636*BODY_PAGE_ROW_CAP);
assert.equal(measured.timeStopMs,BODY_TIME_STOP_MS);
assert.equal(measured.metadataGetCap,3);
assert.equal(measured.consistency,'two_pass_repeatability_not_snapshot');
assert.equal(measured.bookmarkPinsSql,false);
assert.equal(measured.bookmarkGatesPass,false);
assert.equal(measured.retries,0);
const shifted=bodyPassPlan({filmCount:15523,redirectCount:0});
assert.equal(shifted.ok,true);
assert.equal(shifted.pages,78);
assert.equal(shifted.lastPageRows,123);
assert.equal(bodyPassPlan({filmCount:FILM_ROW_STOP+1,redirectCount:0}).decision,'film_row_stop');
assert.equal(bodyPassPlan({filmCount:0,redirectCount:0}).pages,0);
assert.equal(bodyPassPlan({filmCount:0,redirectCount:0}).redirectPages,1);
const exact=bodyPassPlan({filmCount:400,redirectCount:400});
assert.equal(exact.terminalFilmPages,1);
assert.equal(exact.filmPageStatements,9);
assert.equal(exact.redirectPages,2);
assert.equal(exact.redirectTerminalPages,1);
assert.equal(CLAIMS_COUNT_SQL.includes('film_external_id'),true);
assert.equal(ALIAS_COUNT_SQL.includes('film_alias'),true);
assert.equal(ALIAS_SHORT_COUNT_SQL.includes('letterboxd_short_code'),true);
assert.equal(REDIRECT_COUNT_SQL.includes('film_redirect'),true);
assert.match(BODY_CLAIMS_SQL,/LIMIT \?$/);
assert.match(BODY_ALIAS_SQL,/LIMIT \?$/);
assert.match(REDIRECT_KEYSET_SQL,/ORDER BY from_id LIMIT \?$/);
const overflowPage=bodyObserve([{kind:'page',success:true,returned:BODY_PAGE_PROBE_LIMIT,rowsRead:BODY_PAGE_PROBE_LIMIT,rowsWritten:1,observedAt:'2026-12-15T16:00:00.000Z'}]);
assert.equal(overflowPage.decision,'rows_written');
assert.equal(overflowPage.sendNext,null);
assert.equal(overflowPage.rowsWritten,1);
assert.equal(overflowPage.rowsRead,BODY_PAGE_PROBE_LIMIT);
const capped=bodyObserve([{kind:'page',success:true,returned:BODY_PAGE_PROBE_LIMIT,rowsRead:BODY_PAGE_PROBE_LIMIT,rowsWritten:0,observedAt:'2026-12-15T16:00:00.000Z'}]);
assert.equal(capped.decision,'page_overflow');
assert.equal(capped.sendNext,null);
const missingAccounting=bodyObserve([{kind:'count',success:true,rowsRead:null,rowsWritten:0,observedAt:'2026-12-15T16:00:00.000Z'}]);
assert.equal(missingAccounting.decision,'accounting_unknown');
assert.equal(missingAccounting.rowsRead,null);
const timed=bodyObserve([
 {kind:'count',success:true,rowsRead:1,rowsWritten:0,observedAt:'2026-12-15T16:00:00.000Z'},
 {kind:'count',success:true,rowsRead:1,rowsWritten:0,observedAt:'2026-12-15T16:15:00.000Z'},
]);
assert.equal(timed.decision,'time_stop');
assert.equal(timed.sendNext,null);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s9-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text,encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const file=path.join(root,'chain.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
for(const name of REQUIRED_INDEXES)assert.equal(rows(file,`SELECT name FROM sqlite_master WHERE type='index' AND name='${name}'`)[0].name,name);
function plan(sql){
 const result=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+sql.replace(/\?/g,"'x'")+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return result.stdout;
}
assert.match(plan(FILM_PAGE_SQL),/USING INDEX sqlite_autoindex_film_1/);
assert.match(plan(CLAIMS_PAGE_SQL),/INDEX sqlite_autoindex_film_external_id_1/);
assert.doesNotMatch(plan(CLAIMS_PAGE_SQL),/TEMP B-TREE/);
assert.match(plan(ALIAS_PAGE_SQL),/INDEX sqlite_autoindex_film_alias_1/);
assert.match(plan(REDIRECT_PAGE_SQL),/USING INDEX sqlite_autoindex_film_redirect_1/);
assert.match(VALUE_LOOKUP_SQL,/LIMIT \?$/);
assert.doesNotMatch(VALUE_LOOKUP_SQL,/ORDER BY/);
assert.match(plan(VALUE_LOOKUP_SQL),/USING INDEX film_external_id_by_scheme_value/);
assert.doesNotMatch(plan(VALUE_LOOKUP_SQL),/TEMP B-TREE/);
assert.match(plan(ALIAS_RANGE_COUNT_SQL),/INDEX sqlite_autoindex_film_alias_1/);
assert.match(plan(INDEXES_PRESENT_SQL),/SCAN sqlite_master/);
assert.match(plan(FILM_COUNT_SQL),/sqlite_autoindex_film_1|SCAN film/);

const proven=(lid,tmdb)=>JSON.stringify(claimProvenanceOf({entry:{letterboxd:lid,tmdb},basis:'persisted_basis',evidenceKey:'ab'.repeat(32)}));
const loose=JSON.stringify({source:'historical_inferred',rule:'historical_inferred_v1',tmdb:'4'});

function ownLookups(film){
 const map={};
 const trusted=(film.claims||[]).filter(row=>row.scheme==='tmdb'&&row.trusted===1&&row.conflicting===0);
 if(trusted.length===1)map['tmdb:'+trusted[0].value]=[{film_id:film.id,trusted:1,conflicting:0}];
 const lids=new Set();
 for(const row of film.claims||[])if(row.scheme==='letterboxd'&&row.trusted===1&&row.conflicting===0)lids.add(String(row.value));
 for(const code of film.shortCodes||[])if(/^[A-Za-z0-9_-]{1,80}$/.test(code))lids.add(code);
 const historical=/^film:(?!tmdb:)([A-Za-z0-9_-]{1,80})$/.exec(film.id);
 if(historical)lids.add(historical[1]);
 for(const lid of lids){
  const held=(film.claims||[]).some(claim=>claim.scheme==='letterboxd'&&claim.value===lid&&claim.trusted===1&&claim.conflicting===0);
  map['letterboxd:'+lid]=held?[{film_id:film.id,trusted:1,conflicting:0}]:[];
 }
 return map;
}

const films=[
 {id:'film:tmdb:1',canonicalIdentity:'tmdb:1',claims:[{scheme:'tmdb',value:'1',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:tmdb:2',canonicalIdentity:'tmdb:2',claims:[{scheme:'tmdb',value:'2',trusted:1,conflicting:0},{scheme:'tmdb',value:'9',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:abc',canonicalIdentity:'tmdb:3',claims:[{scheme:'tmdb',value:'3',trusted:1,conflicting:0}],shortCodes:[]},
 {id:'film:def',canonicalIdentity:'tmdb:4',claims:[{scheme:'tmdb',value:'4',trusted:1,conflicting:0},{scheme:'letterboxd',value:'def',trusted:1,conflicting:0,provenanceJson:proven('def','4')}],shortCodes:['def']},
 {id:'film:tmdb:5',canonicalIdentity:'tmdb:5',claims:[{scheme:'tmdb',value:'5',trusted:1,conflicting:0}],shortCodes:['bad value']},
 {id:'film:tmdb:6',canonicalIdentity:'tmdb:6',claims:[{scheme:'tmdb',value:'6',trusted:1,conflicting:0},{scheme:'letterboxd',value:'other',trusted:1,conflicting:0}],shortCodes:['zzz']},
 {id:'film:ghi',canonicalIdentity:null,claims:[],shortCodes:[]},
 {id:'film:tmdb:8',canonicalIdentity:'tmdb:8',claims:[{scheme:'tmdb',value:'8',trusted:1,conflicting:0},{scheme:'letterboxd',value:'hhh',trusted:0,conflicting:0}],shortCodes:[]},
 {id:'film:tmdb:11',canonicalIdentity:'tmdb:11',claims:[{scheme:'tmdb',value:'11',trusted:1,conflicting:0},{scheme:'letterboxd',value:'loose',trusted:1,conflicting:0,provenanceJson:loose}],shortCodes:[]},
];
const classified=classifyCorpus(films,ownLookups);
const byId=Object.fromEntries(classified.map(row=>[row.id,row]));
assert.equal(byId['film:tmdb:1'].disposition,'no_change');
assert.deepEqual(byId['film:tmdb:1'].groups,['lid_absent_allowed']);
assert.equal(byId['film:tmdb:2'].disposition,'conflict');
assert.equal(byId['film:abc'].disposition,'lead');
assert.equal(byId['film:abc'].reason,'historical_id_needs_proof');
assert.equal(byId['film:abc'].proposedLid,'abc');
assert.equal(byId['film:abc'].groups.includes('adr_0184_lead'),false);
assert.equal(byId['film:def'].disposition,'no_change');
assert.equal(byId['film:def'].reason,'inferred_trusted_already_applied');
assert.ok(byId['film:def'].groups.includes('inferred_trusted'));
assert.equal(byId['film:tmdb:5'].reason,'invalid_stored_identifier');
assert.equal(classifyFilm(films[4],{}).reason,'invalid_stored_identifier');
assert.equal(classifyFilm({id:'film:tmdb:5',canonicalIdentity:'tmdb:5',claims:films[4].claims,shortCodes:['eee']},{}).reason,'lookup_incomplete');
assert.equal(byId['film:tmdb:6'].disposition,'conflict');
assert.equal(byId['film:ghi'].reason,'no_trusted_tmdb');
assert.equal(byId['film:tmdb:8'].disposition,'conflict');
assert.equal(byId['film:tmdb:11'].reason,'inferred_provenance_not_writer_shape');
assert.equal(aggregate(classified).candidateCount,0);
const malformed={id:'film:tmdb:12',canonicalIdentity:'tmdb:12',claims:[{scheme:'tmdb',value:'12',trusted:1,conflicting:0},{scheme:'letterboxd',value:'bad lid',trusted:1,conflicting:0}],shortCodes:[]};
assert.notEqual(classifyFilm(malformed,{'tmdb:12':[{film_id:malformed.id,trusted:1,conflicting:0}],'letterboxd:bad lid':[{film_id:malformed.id,trusted:1,conflicting:0}]}).disposition,'no_change');
const blocked={id:'film:tmdb:13',canonicalIdentity:'tmdb:13',claims:[{scheme:'tmdb',value:'13',trusted:1,conflicting:0},{scheme:'tmdb',value:'14',trusted:1,conflicting:0}],shortCodes:['dup']};
const open={id:'film:tmdb:15',canonicalIdentity:'tmdb:15',claims:[{scheme:'tmdb',value:'15',trusted:1,conflicting:0}],shortCodes:['dup']};
const openLookups={'tmdb:13':[{film_id:blocked.id,trusted:1,conflicting:0}],'tmdb:15':[{film_id:open.id,trusted:1,conflicting:0}],'letterboxd:dup':[]};
const mixed=classifyCorpus([blocked,open],film=>film.id==='film:tmdb:15'?{'tmdb:15':openLookups['tmdb:15'],'letterboxd:dup':[]}:{'tmdb:13':openLookups['tmdb:13']});
assert.equal(mixed[0].reason,'owner_collision');
assert.equal(mixed[1].reason,'proposed_lid_shared');

const shared=(lid)=>({claims:[{scheme:'tmdb',value:lid==='same'?'21':'22',trusted:1,conflicting:0}],shortCodes:[lid]});
const left={id:'film:tmdb:21',canonicalIdentity:'tmdb:21',...shared('same'),claims:[{scheme:'tmdb',value:'21',trusted:1,conflicting:0}]};
const right={id:'film:tmdb:22',canonicalIdentity:'tmdb:22',claims:[{scheme:'tmdb',value:'22',trusted:1,conflicting:0}],shortCodes:['same']};
const clear={'tmdb:21':[{film_id:'film:tmdb:21',trusted:1,conflicting:0}],'tmdb:22':[{film_id:'film:tmdb:22',trusted:1,conflicting:0}],'letterboxd:same':[]};
const both=classifyCorpus([left,right],film=>film.id==='film:tmdb:21'?{'tmdb:21':clear['tmdb:21'],'letterboxd:same':[]}:{'tmdb:22':clear['tmdb:22'],'letterboxd:same':[]});
assert.deepEqual(both.map(row=>row.reason),['proposed_lid_shared','proposed_lid_shared']);
const keptBundle={...left,lookups:{'tmdb:21':clear['tmdb:21'],'letterboxd:same':[]}};
const renamedBundle={...left,shortCodes:['xyz'],lookups:{'tmdb:21':clear['tmdb:21'],'letterboxd:xyz':[]}};
assert.equal(classifyFilm(keptBundle,keptBundle.lookups).disposition,'lead');
assert.equal(classifyFilm(renamedBundle,renamedBundle.lookups).disposition,'lead');
assert.equal(aggregate([classifyFilm(keptBundle,keptBundle.lookups)]).leadCount,1);
assert.throws(()=>comparePasses([keptBundle],[renamedBundle]),/pass_mismatch/);
const claimed=(lid,key)=>({id:'film:tmdb:40',canonicalIdentity:'tmdb:40',redirectTo:null,shortCodes:[],claims:[{scheme:'tmdb',value:'40',trusted:1,conflicting:0},{scheme:'letterboxd',value:lid,trusted:1,conflicting:0,provenanceJson:proven(lid,'40').replace('ab'.repeat(32),key)}],lookups:{'tmdb:40':[{film_id:'film:tmdb:40',trusted:1,conflicting:0}],['letterboxd:'+lid]:[{film_id:'film:tmdb:40',trusted:1,conflicting:0}]}});
const pairA=claimed('abc','ab'.repeat(32));
const pairB=claimed('xyz','ab'.repeat(32));
const proofB=claimed('abc','cd'.repeat(32));
assert.equal(classifyFilm(pairA,pairA.lookups).disposition,'no_change');
assert.equal(classifyFilm(pairB,pairB.lookups).disposition,'no_change');
assert.equal(classifyFilm(proofB,proofB.lookups).reason,classifyFilm(pairA,pairA.lookups).reason);
assert.throws(()=>comparePasses([pairA],[pairB]),/pass_mismatch/);
assert.throws(()=>comparePasses([pairA],[proofB]),/pass_mismatch/);
const pairLeft=reconcilePages([[pairA]],{pageSize:1,expectedFilms:1});
const pairRight=reconcilePages([[pairB]],{pageSize:1,expectedFilms:1});
const proofRight=reconcilePages([[proofB]],{pageSize:1,expectedFilms:1});
assert.deepEqual(pairLeft.published.byDisposition,pairRight.published.byDisposition);
assert.deepEqual(pairLeft.published.byDisposition,proofRight.published.byDisposition);
assert.notEqual(pairLeft.digest,pairRight.digest);
assert.notEqual(pairLeft.digest,proofRight.digest);
assert.equal(pairLeft.digest,privateDigest([pairA]));
const bundled={id:'film:tmdb:21',canonicalIdentity:'tmdb:21',redirectTo:null,claims:[{scheme:'tmdb',value:'21',trusted:1,conflicting:0}],shortCodes:['same'],lookups:{'tmdb:21':[{film_id:'film:tmdb:21',trusted:1,conflicting:0}],'letterboxd:same':[]}};
const unhashed={'tmdb:21':bundled.lookups['tmdb:21'],'letterboxd:same':[{film_id:'film:tmdb:99',trusted:1,conflicting:0}]};
assert.equal(classifyFilm(bundled,unhashed).disposition,'conflict');
const boundReport=reconcilePages([[bundled]],{pageSize:1,expectedFilms:1,lookupsFor:()=>unhashed});
assert.equal(boundReport.published.byDisposition.lead,1);
assert.equal(boundReport.digest,privateDigest([bundled]));

const ordered=films.map(film=>({...film,lookups:ownLookups(film)})).sort((a,b)=>a.id<b.id?-1:1);
const report=reconcilePages([ordered.slice(0,3),ordered.slice(3,6),ordered.slice(6)],{pageSize:3,expectedFilms:ordered.length});
assert.equal(report.published.candidateCount,0);
assert.equal(Object.hasOwn(report.published,'candidates'),false);
assert.throws(()=>reconcilePages([ordered.slice(0,3)],{pageSize:3,expectedFilms:ordered.length}),/coverage/);
assert.throws(()=>reconcilePages([[ordered[1],ordered[0]]],{pageSize:2,expectedFilms:2}),/id_order/);
const cost=estimateCost({filmRows:406,valueLookups:50});
assert.equal(cost.notABound,true);
assert.equal(cost.scope,'one_forward_pass_only');
assert.equal(Object.hasOwn(cost,'boundIfCapsEnforced'),false);
assert.equal(estimateCost({filmRows:50001,valueLookups:0}).stop,'film_row_stop');

const quote=value=>"'"+String(value).replaceAll("'","''")+"'";
const bbb=proven('bbb','31');
assert.equal(sqlite(file,`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:tmdb:30',1,'tmdb:30','A','2026-12-15T00:00:00Z'),
 ('film:tmdb:31',1,'tmdb:31','B','2026-12-15T00:00:00Z'),
 ('film:tmdb:32',1,'tmdb:32','C','2026-12-15T00:00:00Z'),
 ('film:tmdb:33',1,'tmdb:33','D','2026-12-15T00:00:00Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('film:tmdb:30','tmdb','30',1,0,NULL),
 ('film:tmdb:31','tmdb','31',1,0,NULL),
 ('film:tmdb:31','letterboxd','bbb',1,0,${quote(bbb)}),
 ('film:tmdb:32','tmdb','32',1,0,NULL),
 ('film:tmdb:33','tmdb','33',1,0,NULL);
INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:33','film:tmdb:31','2026-12-15T00:00:00Z');
INSERT INTO film_alias (film_id,kind,value) VALUES
 ('film:tmdb:30','letterboxd_short_code','dup'),
 ('film:tmdb:32','letterboxd_short_code','dup'),
 ('film:tmdb:30','original_title','not a lid');
`).status,0);
const bind=(sql,params)=>{let index=0;return sql.replace(/\?/g,()=>quote(params[index++]));};
function walk(){
 const built=[];
 let after='';
 let aliasVisited=0;
 let aliasReturned=0;
 for(;;){
  const page=rows(file,bind(FILM_PAGE_SQL,[after,2]));
  if(!page.length)break;
  const upper=page.at(-1).id;
  const claims=rows(file,bind(CLAIMS_PAGE_SQL,[after,upper]));
  const aliases=rows(file,bind(ALIAS_PAGE_SQL,[after,upper]));
  const redirects=rows(file,bind(REDIRECT_PAGE_SQL,[after,upper]));
  aliasVisited+=rows(file,bind(ALIAS_RANGE_COUNT_SQL,[after,upper]))[0].n;
  aliasReturned+=aliases.length;
  for(const film of page){
   film.canonicalIdentity=film.canonical_identity;
   film.claims=claims.filter(row=>row.film_id===film.id);
   film.shortCodes=aliases.filter(row=>row.film_id===film.id).map(row=>row.value);
   film.redirectTo=redirects.find(row=>row.from_id===film.id)?.to_film_id??null;
   const lookups={};
   const tmdb=film.claims.find(row=>row.scheme==='tmdb'&&Number(row.trusted)===1);
   const tmdbProbe=acceptLookup(rows(file,bind(VALUE_LOOKUP_SQL,['tmdb',tmdb.value,LOOKUP_PROBE_LIMIT])));
   assert.equal(tmdbProbe.ok,true);
   lookups['tmdb:'+tmdb.value]=tmdbProbe.rows;
   const lids=new Set(film.claims.filter(row=>row.scheme==='letterboxd').map(row=>row.value).concat(film.shortCodes));
   for(const value of lids){
    const found=acceptLookup(rows(file,bind(VALUE_LOOKUP_SQL,['letterboxd',value,LOOKUP_PROBE_LIMIT])));
    assert.equal(found.ok,true);
    lookups['letterboxd:'+value]=found.rows;
   }
   built.push({...film,lookups});
  }
  after=upper;
 }
 return {built,aliasVisited,aliasReturned};
}
const first=walk();
const second=walk();
assert.equal(first.built.length,4);
assert.ok(first.aliasVisited>first.aliasReturned);
comparePasses(first.built,second.built);
const fromSql=classifyCorpus(first.built,film=>first.built.find(row=>row.id===film.id).lookups);
assert.equal(fromSql.find(row=>row.id==='film:tmdb:31').reason,'inferred_trusted_already_applied');
assert.equal(fromSql.find(row=>row.id==='film:tmdb:33').reason,'owner_collision');
assert.deepEqual(fromSql.filter(row=>row.id==='film:tmdb:30'||row.id==='film:tmdb:32').map(row=>row.reason),['proposed_lid_shared','proposed_lid_shared']);
const pageReport=reconcilePages([first.built.slice(0,2),first.built.slice(2)],{pageSize:2,expectedFilms:4});
assert.equal(pageReport.digest,privateDigest(corpusLookups(first.built)));
const covered=corpusLookups(first.built);
const absent=corpusLookups([{id:'film:tmdb:40',claims:[{scheme:'tmdb',value:'40',trusted:1,conflicting:0}],shortCodes:['solo']}])[0];
assert.equal(Object.hasOwn(absent.lookups,'letterboxd:solo'),true);
assert.deepEqual(absent.lookups['letterboxd:solo'],[]);
assert.equal(Object.hasOwn(absent.lookups,'letterboxd:never'),false);
assert.equal(classifyFilm(absent,{}).reason,'lookup_incomplete');
assert.deepEqual(classifyCorpus(covered,film=>film.lookups).filter(row=>row.id==='film:tmdb:30'||row.id==='film:tmdb:32').map(row=>row.reason),['proposed_lid_shared','proposed_lid_shared']);
const sharedPages=reconcilePages([covered.filter(row=>row.id==='film:tmdb:30'),covered.filter(row=>row.id==='film:tmdb:32')],{pageSize:1,expectedFilms:2});
assert.equal(sharedPages.published.byDisposition.conflict,2);
assert.equal(JSON.stringify(sharedPages.films[0].lookups).includes('VALUE_LOOKUP'),false);
const published=pageReport.published;
assert.equal(published.byDisposition.conflict,3);
assert.equal(published.byDisposition.no_change,1);
assert.equal(published.candidateCount,0);
const overflowCount=LOOKUP_PROBE_LIMIT+5;
const overflow=Array.from({length:overflowCount},(_,index)=>`('film:tmdb:${100+index}',1,'tmdb:${100+index}','O','2026-12-15T00:00:00Z')`).join(',');
const overflowClaims=Array.from({length:overflowCount},(_,index)=>`('film:tmdb:${100+index}','letterboxd','overflow',0,0,NULL)`).join(',');
assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ${overflow};\nINSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ${overflowClaims};`).status,0);
const probed=rows(file,bind(VALUE_LOOKUP_SQL,['letterboxd','overflow',LOOKUP_PROBE_LIMIT]));
assert.equal(probed.length,LOOKUP_PROBE_LIMIT);
assert.equal(acceptLookup(probed).stop,'lookup_row_cap');
function wide(count,token){
 const filmValues=[];
 const claimValues=[];
 for(let index=count;index>=1;index--){
  const id=`film:wide:${token}:${String(index).padStart(5,'0')}`;
  filmValues.push(`(${quote(id)},1,NULL,'W','2026-12-15T00:00:00Z')`);
  claimValues.push(`(${quote(id)},'letterboxd',${quote(token)},0,0,NULL)`);
 }
 assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ${filmValues.join(',')};\nINSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ${claimValues.join(',')};`).status,0);
}
function vmSteps(token){
 const result=spawnSync('sqlite3',[file],{input:`.stats on\n${bind(VALUE_LOOKUP_SQL,['letterboxd',token,LOOKUP_PROBE_LIMIT])};\n`,encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 const match=/Virtual Machine Steps:\s+(\d+)/.exec(result.stdout);
 assert.ok(match,result.stdout);
 return Number(match[1]);
}
wide(26,'few');
wide(2600,'many');
const fewSteps=vmSteps('few');
const manySteps=vmSteps('many');
assert.equal(rows(file,bind(VALUE_LOOKUP_SQL,['letterboxd','many',LOOKUP_PROBE_LIMIT])).length,LOOKUP_PROBE_LIMIT);
assert.ok(manySteps<fewSteps*4,`vm steps grew with multiplicity: ${fewSteps} -> ${manySteps}`);

assert.equal(sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:zzz','film:tmdb:31','2026-12-15T00:00:00Z');`).status,0);
const tail=rows(file,bind(REDIRECT_KEYSET_SQL,['film:tmdb:33',BODY_PAGE_PROBE_LIMIT]));
assert.equal(tail.some(row=>row.from_id==='film:zzz'),true);
const retiredBefore=privateDigest(covered,[{from_id:'film:zzz',to_film_id:'film:tmdb:31'}]);
const retiredAfter=privateDigest(covered,[{from_id:'film:zzz',to_film_id:'film:tmdb:30'}]);
assert.notEqual(retiredBefore,retiredAfter);
const reasons=(target)=>classifyCorpus(corpusLookups(first.built),film=>film.lookups).map(row=>row.id+':'+row.reason).join();
assert.equal(reasons('film:tmdb:31'),reasons('film:tmdb:30'));
const holders=Array.from({length:LOOKUP_PROBE_LIMIT},(_,index)=>({id:'film:tmdb:'+(200+index),canonicalIdentity:'tmdb:'+(200+index),claims:[{scheme:'tmdb',value:String(200+index),trusted:1,conflicting:0},{scheme:'letterboxd',value:'crowd',trusted:1,conflicting:0}],shortCodes:[]}));
const crowded=corpusLookups(holders);
assert.equal(classifyFilm(crowded[0],crowded[0].lookups).reason,'lookup_capped');
