// AIR-976 (ADR 0267, Accepted). Offline checks and measurement on the real migration chain. Usage: node scripts/air-976-carry-over-measure.mjs
// It prints one JSON report and exits non-zero when an assertion fails. Local SQLite only; no production state; it writes only a temporary database. Times are local
// stand-in times, not D1 times: the plans, row counts and assertions are the evidence. The column `discovery_replayed_at` is added to the TEMPORARY database by an ALTER
// that stands in for the migration that implementation will propose; no migration file exists and none is proposed here.
//
//  1. read cost: the shipped Finds page statement against the single-statement carry-over read, for B empty, half filled and complete (7 000 slots in A);
//  2. consistency: the two-statement read loses every show when B takes the free addresses between the statements (review finding 1); the single statement cannot;
//  3. identity: one Film per identity across membership changes (review finding 2);
//  4. the mark: guarded write, missing column, selection over the chain A, B, C (review finding 3).
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import * as PublishedEpg from '../src/published-epg.js';
import {migrated,sql} from '../tests/prediction-d1-flow-lib.mjs';

const hour=3600000,now=Date.now(),from=now-72*hour,to=now+24*hour,SLOTS=7000,FILMS=5000;
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const file=migrated(),q=v=>"'"+String(v).replace(/'/g,"''")+"'";
// Migration 0091 now adds the column to the real chain. This measurement states the contract on both sides, so it starts from the pre-column schema (v90 shape) and adds the column itself in section 4.
if(Number(sql(file,"SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'")[0].n)===1)sql(file,'ALTER TABLE published_epg_generation DROP COLUMN discovery_replayed_at');
sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
const address=n=>({channel:n%60,start:from+Math.floor((n*7919)%(96*60))*60000+n});
const slot=(run,n,basis,filmId)=>{const a=address(n);return `(${q(run)},${q(filmId)},${q('c-'+a.channel)},${a.start},${a.start+2*hour},${q('Ch'+a.channel)},${q(basis)},'slot')`;};
const film=n=>'tmdb_'+(1000+(n%FILMS));
const insertShows=list=>{for(let i=0;i<list.length;i+=500)sql(file,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES '+list.slice(i,i+500).join(','));};
const pointers=[];
for(let n=0;n<FILMS;n++)pointers.push(`(${q('tmdb_'+(1000+n))},${q('pv/'+n)},'sha','2026-12-20T00:00:00.000Z',${q(JSON.stringify({predictedRating:5-n/FILMS,probability4Plus:.9,confidence:'high',stale:false}))},${5-n/FILMS})`);
for(let i=0;i<pointers.length;i+=500)sql(file,'INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES '+pointers.slice(i,i+500).join(','));
const rowsA=[];for(let n=0;n<SLOTS;n++)rowsA.push(slot(A,n,'discovery',film(n)));
insertShows(rowsA);
// B holds 400 title-match rows: 300 on addresses A also holds (n 0..299), 100 elsewhere (n 20000..20099). The replay then assigns n 300.. (A's addresses). The sets are disjoint.
const titleMatch=[];
for(let n=0;n<300;n++)titleMatch.push(slot(B,n,'title','tmdb_'+(9000+n)));
for(let n=0;n<100;n++)titleMatch.push(slot(B,20000+n,'title','tmdb_'+(9300+n)));
insertShows(titleMatch);
const fillB=count=>{sql(file,`DELETE FROM published_epg_show WHERE programme_run_id=${q(B)} AND basis='discovery'`);const list=[];for(let n=0;n<count;n++)list.push(slot(B,300+n,'discovery',film(300+n)));insertShows(list);};
const assertDisjointB=()=>{const r=sql(file,`SELECT COUNT(*) AS n, COUNT(DISTINCT channel_id||'/'||start_ms) AS u FROM published_epg_show WHERE programme_run_id=${q(B)}`)[0];assert.equal(r.n,r.u,'B addresses must be unique');return r.n;};

// The proposed predicate. Carried rows: catalog keys only (`tmdb_<n>`), never a Film that the pinned run holds as a member by key or by a trusted Letterboxd-TMDB claim, and
// only where the pinned run has no row at the same (channel, start). `MEMBER` is a copy of FINDS_GENERATION_MEMBER with the pinned run bound to ?.
const OCC=a=>`NOT EXISTS (SELECT 1 FROM published_epg_show o INDEXED BY published_epg_show_by_generation WHERE o.programme_run_id=? AND o.start_ms=${a}.start_ms AND o.channel_id=${a}.channel_id)`;
const MEMBER=a=>`${a}.film_id NOT IN (SELECT film_id FROM published_epg_member WHERE programme_run_id=?) AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb JOIN film_external_id lid ON lid.film_id=tmdb.film_id AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0 JOIN published_epg_member m ON m.programme_run_id=? AND m.film_id=lid.value WHERE tmdb.scheme='tmdb' AND tmdb.trusted=1 AND tmdb.conflicting=0 AND tmdb.value=substr(${a}.film_id,6) AND ${a}.film_id='tmdb_'||tmdb.value)`;
const EFFECTIVE=a=>`${a}.programme_run_id IN (?,?) AND (${a}.programme_run_id=? OR (substr(${a}.film_id,1,5)='tmdb_' AND ${OCC(a)} AND ${MEMBER(a)}))`; // params: pinned, carry, pinned, pinned, pinned, pinned
const effectiveParams=(carry)=>[B,carry,B,B,B,B];

const current=PublishedEpg.findsPageQuery({programmeRunId:B,from,to,now,minRating:4,minProbability:.7,limit:16});
const OLD="s.programme_run_id=? AND s.start_ms>? AND s.start_ms<?";
assert.ok(current.sql.includes(OLD),'page SQL shape changed');
const restParams=current.params.slice(3);                       // [run, run, minRating, minProbability, limit] after the first run, from, to
const pageSelect="SELECT s.film_id AS film_id";
assert.ok(current.sql.startsWith(pageSelect),'page SELECT shape changed');
// The shipped legacy page statement now selects its own sort keys (k1, k2), as the single-statement read of `readFindsPage` needs; older shapes get them added here.
const withKeys=current.sql.includes(' AS k1')?current.sql:current.sql.replace(pageSelect+" FROM",pageSelect+", MAX(p.predicted_rating) AS k1, MAX(CAST(json_extract(p.display_json,'$.probability4Plus') AS REAL)) AS k2 FROM");
const pageNew=carry=>({sql:withKeys.replace(OLD,EFFECTIVE('s')+' AND s.start_ms>? AND s.start_ms<?'),params:[...effectiveParams(carry),from,to,...restParams]});
// ONE statement: the ordered page and its shows from one snapshot. The reader sorts the 'p' rows by (k1 desc, k2 desc, film_id).
const combined=carry=>{const p=pageNew(carry);return {sql:`WITH page AS (${p.sql}) SELECT 'p' AS kind, film_id, k1, k2, NULL AS channel_id, NULL AS channel, NULL AS start_ms, NULL AS end_ms, NULL AS match_reason FROM page UNION ALL SELECT 's', s.film_id, NULL, NULL, s.channel_id, s.channel, s.start_ms, s.end_ms, s.match_reason FROM published_epg_show s WHERE ${EFFECTIVE('s')} AND s.basis='discovery' AND s.start_ms>? AND s.start_ms<? AND s.film_id IN (SELECT film_id FROM page)`,params:[...p.params,...effectiveParams(carry),from,to]};};
const showsOld="SELECT film_id,channel_id,channel,start_ms,end_ms,match_reason FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' AND start_ms>? AND start_ms<? AND film_id IN (SELECT value FROM json_each(?)) ORDER BY start_ms,channel_id,film_id";
const showsTwoStatement="SELECT s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.match_reason FROM published_epg_show s WHERE "+EFFECTIVE('s')+" AND s.basis='discovery' AND s.start_ms>? AND s.start_ms<? AND s.film_id IN (SELECT value FROM json_each(?)) ORDER BY s.start_ms,s.channel_id,s.film_id";
const assignedOld="SELECT film_id,channel_id,channel,start_ms,end_ms,match_reason FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' ORDER BY start_ms,channel_id,film_id";
const assignedNew="SELECT s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.match_reason FROM published_epg_show s WHERE "+EFFECTIVE('s')+" AND s.basis='discovery' ORDER BY s.start_ms,s.channel_id,s.film_id";

const open=()=>new DatabaseSync(file);
const run=(d,statement,params,reps=15)=>{const stmt=d.prepare(statement);const t=[];let out;for(let i=0;i<reps;i++){const s=performance.now();out=stmt.all(...params);t.push(performance.now()-s);}t.sort((a,b)=>a-b);return {rows:out.length,ms:+t[Math.floor(reps/2)].toFixed(2),out};};
const planOf=(d,statement,params)=>d.prepare('EXPLAIN QUERY PLAN '+statement).all(...params).map(r=>r.detail).join(' | ');
const split=out=>{const page=out.filter(r=>r.kind==='p').sort((a,b)=>b.k1-a.k1||b.k2-a.k2||String(a.film_id).localeCompare(String(b.film_id))).map(r=>r.film_id);const shows=out.filter(r=>r.kind==='s');return {page,shows};};
const report={slotsInA:SLOTS,cost:{},consistency:{},identity:{},mark:{}};

// 1. cost
for(const [name,count,carry] of [['B empty',0,A],['B half filled (3500)',3500,A],['B complete (7000), carry-over off',7000,null]]){
 fillB(count);const bRows=assertDisjointB();
 const d=open();
 const base=run(d,current.sql,current.params),next=run(d,combined(carry).sql,combined(carry).params);
 const {page,shows}=split(next.out);
 const baseIds=base.out.map(r=>r.film_id);
 const shBase=run(d,showsOld,[B,from,to,JSON.stringify(baseIds)]);
 const asBase=run(d,assignedOld,[B]),asNew=run(d,assignedNew,effectiveParams(carry));
 assert.ok(page.every(id=>shows.some(s=>s.film_id===id)),'every page Film has a show in the same statement');
 if(carry===null)assert.deepEqual(page,baseIds,'carry-over off returns the current page');
 report.cost[name]={bRows,pageCurrent:{rows:base.rows,ms:base.ms},combinedPageAndShows:{pageRows:page.length,showRows:shows.length,ms:next.ms},showsCurrent:{rows:shBase.rows,ms:shBase.ms},completedReadCurrent:{rows:asBase.rows,ms:asBase.ms},completedReadCarryOver:{rows:asNew.rows,ms:asNew.ms}};
 if(name==='B empty')report.cost.plans={combined:planOf(d,combined(carry).sql,combined(carry).params).replace(/ \| SEARCH (tmdb|lid|m|a|c|w|r|p) USING [^|]*/g,'').slice(0,1500),completedRead:planOf(d,assignedNew,effectiveParams(carry)).replace(/ \| SEARCH (tmdb|lid|m|a|c|w|r|p) USING [^|]*/g,'').slice(0,900)};
 d.close();
}

// 2. consistency. B empty again; carry-over on.
fillB(0);assertDisjointB();
{
 const d=open(),pair=effectiveParams(A);
 const p1=pageNew(A),first=run(d,p1.sql,p1.params,1).out.sort((a,b)=>b.k1-a.k1||b.k2-a.k2||String(a.film_id).localeCompare(String(b.film_id))).map(r=>r.film_id);
 assert.equal(first.length,16);
 const beforeRows=run(d,showsTwoStatement,[...pair,from,to,JSON.stringify(first)],1).out;
 const before=beforeRows.length;
 d.close();
 // The free addresses are the ones the first read actually returned (the other address of each selected Film is already held by a B title-match row).
 // Between the two statements B takes exactly those 16 addresses with 16 OTHER qualifying Films (they have prediction pointers): what a replay chunk or a revalidation does.
 assert.equal(beforeRows.length,16);
 const bBefore=assertDisjointB();
 const replacements=beforeRows.map((r,i)=>({film:'tmdb_'+(1300+i),channel:r.channel_id,start:r.start_ms}));
 sql(file,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES '+replacements.map(r=>`(${q(B)},${q(r.film)},${q(r.channel)},${r.start},${r.start+2*hour},'x','discovery','slot')`).join(','));
 assert.equal(replacements.length,16);
 assert.equal(assertDisjointB(),bBefore+16,'B has 16 more rows and every B address is still unique');
 const d2=open();
 const after=run(d2,showsTwoStatement,[...pair,from,to,JSON.stringify(first)],1).rows;
 const fresh=split(run(d2,combined(A).sql,combined(A).params,1).out);
 // The replacements are eligible Films: the current page SQL over B alone (its only discovery rows are these 16) returns exactly them.
 const eligible=run(d2,current.sql,current.params,1).out.map(r=>r.film_id).sort();
 d2.close();
 assert.deepEqual(eligible,replacements.map(r=>r.film).sort(),'the 16 replacement Films are eligible Finds of B');
 assert.equal(before,16);
 assert.equal(after,0,'the two-statement read loses every show of the selected Films when B takes their addresses between the statements (review finding 1)');
 assert.equal(fresh.page.length,16);
 assert.ok(fresh.page.every(id=>fresh.shows.some(s=>s.film_id===id)),'the single statement returns every page Film with a show');
 report.consistency={twoStatementShowsBefore:before,twoStatementShowsAfterBTakesTheAddresses:after,singleStatementPage:fresh.page.length,singleStatementFilmsWithShows:new Set(fresh.shows.map(s=>s.film_id)).size,
  note:'single statement: ids and shows are read from one snapshot, so no interleaving between them exists; a mark written after the pair was resolved cannot split them either, because the pair is bound into the one statement.'};
 // The mark interleaving: the pair is resolved (carry A), the mark of B is then written, the statement still runs with the resolved pair and stays self-consistent;
 // a fresh request resolves carry-over off and serves B only.
}

// 4. the mark (the column is added to the temporary database only)
{
 const d=open();
 const probe="SELECT COUNT(*) AS present FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'";
 const missing=d.prepare(probe).get().present;
 assert.equal(missing,0);
 let writerError=null;try{d.prepare("UPDATE published_epg_generation SET discovery_replayed_at=? WHERE programme_run_id=? AND discovery_replayed_at IS NULL").run('t',B);}catch(e){writerError=String(e.message);}
 assert.match(writerError,/no such column/,'without the probe the writer fails on the missing column');
 d.exec('ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT');
 assert.equal(d.prepare(probe).get().present,1);
 const GUARDED="UPDATE published_epg_generation SET discovery_replayed_at=? WHERE programme_run_id=? AND discovery_replayed_at IS NULL AND programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')";
 const COALESCED="UPDATE published_epg_generation SET discovery_replayed_at=COALESCE(discovery_replayed_at,?) WHERE programme_run_id=?";
 const g1=d.prepare(GUARDED).run('2026-12-20T16:00:00Z',B).changes,g2=d.prepare(GUARDED).run('2026-12-20T17:00:00Z',B).changes;
 const c1=d.prepare(COALESCED).run('x',B).changes;
 assert.equal(Number(g1),1);assert.equal(Number(g2),0,'the guarded write reports no change once marked');
 assert.equal(Number(c1),1,'the COALESCE form still reports one matched row after the mark (review finding 3)');
 assert.equal(d.prepare('SELECT discovery_replayed_at AS t FROM published_epg_generation WHERE programme_run_id=?').get(B).t,'2026-12-20T16:00:00Z','the first mark is kept');
 const notPinned=d.prepare(GUARDED).run('t',A).changes;assert.equal(Number(notPinned),0,'only the pinned run can be marked');

 // The mark between pair resolution and execution: the pair is resolved (B pinned, unmarked, so A); B is then marked; the bound statement still serves A (and stays self-consistent);
 // a fresh resolution gives no carry-over and the fresh read serves B only (here the 16 replacement Films that B holds).
 d.exec(`UPDATE published_epg_generation SET discovery_replayed_at=NULL; UPDATE published_epg_generation SET discovery_replayed_at='t' WHERE programme_run_id=${q(A)}`);
 const PICK="SELECT CASE WHEN (SELECT discovery_replayed_at FROM published_epg_generation WHERE programme_run_id=?1) IS NOT NULL THEN NULL ELSE (SELECT g.programme_run_id FROM published_epg_generation g WHERE g.discovery_replayed_at IS NOT NULL AND (g.created_at,g.programme_run_id)<(SELECT created_at,programme_run_id FROM published_epg_generation WHERE programme_run_id=?1) ORDER BY g.created_at DESC,g.programme_run_id DESC LIMIT 1) END AS carry";
 const resolved=d.prepare(PICK).get(B).carry;assert.equal(resolved,A);
 assert.equal(Number(d.prepare(GUARDED).run('2026-12-20T16:30:00Z',B).changes),1,'B is marked after the pair was resolved');
 const bound=split(d.prepare(combined(resolved).sql).all(...combined(resolved).params));
 assert.equal(bound.page.length,16);assert.ok(bound.page.every(id=>bound.shows.some(s=>s.film_id===id)),'the bound read is self-consistent');
 assert.ok(bound.page.some(id=>!id.startsWith('tmdb_13')),'the bound read still serves A: it includes Films B does not hold');
 const freshCarry=d.prepare(PICK).get(B).carry;assert.equal(freshCarry,null,'a fresh resolution after the mark gives no carry-over');
 const freshRead=split(d.prepare(combined(freshCarry).sql).all(...combined(freshCarry).params));
 assert.deepEqual([...freshRead.page].sort(),Array.from({length:16},(_,i)=>'tmdb_'+(1300+i)),'a fresh read serves B only');
 assert.ok(freshRead.page.every(id=>freshRead.shows.some(s=>s.film_id===id)));
 report.consistency.markBetweenPairAndExecution={resolvedCarry:'A',boundReadPage:bound.page.length,boundReadServesAFilms:true,freshResolution:null,freshReadFilms:freshRead.page.length,freshReadServesBOnly:true};
 // selection: one statement resolves (pinned mark, carry run)
 const SELECT_CARRY="SELECT CASE WHEN (SELECT discovery_replayed_at FROM published_epg_generation WHERE programme_run_id=?1) IS NOT NULL THEN NULL ELSE (SELECT g.programme_run_id FROM published_epg_generation g WHERE g.discovery_replayed_at IS NOT NULL AND (g.created_at,g.programme_run_id)<(SELECT created_at,programme_run_id FROM published_epg_generation WHERE programme_run_id=?1) ORDER BY g.created_at DESC,g.programme_run_id DESC LIMIT 1) END AS carry";
 const pick=run_=>d.prepare(SELECT_CARRY).get(run_).carry;
 d.exec(`UPDATE published_epg_generation SET discovery_replayed_at=NULL; UPDATE published_epg_generation SET discovery_replayed_at='t' WHERE programme_run_id=${q(A)}`);
 d.exec(`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(C)},'published','2026-12-20T18:00:00Z','x','2026-12-20T18:00:00Z')`);
 const chain={};
 chain['B pinned, B unmarked, A marked']=pick(B);assert.equal(chain['B pinned, B unmarked, A marked'],A);
 chain['C pinned, B unmarked (sparse), A marked']=pick(C);assert.equal(chain['C pinned, B unmarked (sparse), A marked'],A);
 d.prepare(GUARDED.replace("programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')","1=1")).run('t',B);
 chain['B marked while pinned: carry-over off']=pick(B);assert.equal(chain['B marked while pinned: carry-over off'],null);
 chain['C pinned after B marked']=pick(C);assert.equal(chain['C pinned after B marked'],B);
 chain['A never chosen again']=chain['C pinned after B marked']!==A;assert.equal(chain['A never chosen again'],true);
 d.exec(`UPDATE published_epg_generation SET discovery_replayed_at=NULL WHERE programme_run_id=${q(A)}`);
 chain['no earlier marked run (A unmarked, B pinned)']=pick(B);assert.equal(chain['no earlier marked run (A unmarked, B pinned)'],null);
 report.mark={missingColumnWriterError:writerError,probeBefore:missing,guardedFirstChanges:Number(g1),guardedSecondChanges:Number(g2),coalesceSecondChanges:Number(c1),nonPinnedChanges:Number(notPinned),selection:chain};
 d.close();
}

// 3. identity. One Film per identity. Film 'film:42' has TMDB 42 and Letterboxd 'lbx42', both trusted.
{
 fillB(0);
 // Foreign keys are off in the CLI session, so no `film` row is needed for the two external-id rows.
 sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:42','tmdb','42',1,0),('film:42','letterboxd','lbx42',1,0)`);
 sql(file,`INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES (${q(B)},'programme',0,'lbx42')`);
 // A held: tmdb_42 (a catalog Film in A that is a Letterboxd member 'lbx42' in B) and the member key 'lbx77' (a member of A that B no longer lists).
 sql(file,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES '+[`(${q(A)},'tmdb_42','c-id1',${now+hour},${now+3*hour},'Id1','discovery','slot')`,`(${q(A)},'lbx77','c-id2',${now+hour},${now+3*hour},'Id2','discovery','slot')`].join(','));
 const d=open(),carryRows=run(d,assignedNew,effectiveParams(A),1).out.map(r=>r.film_id);
 d.close();
 assert.ok(!carryRows.includes('tmdb_42'),'a carried tmdb key whose Film is a Letterboxd member of B is not carried (the claim join), so the Film is not in both lists');
 assert.ok(!carryRows.includes('lbx77'),'a carried member key is never carried, so no catalog entry with a null TMDB identity appears');
 assert.ok(carryRows.some(id=>id.startsWith('tmdb_1')),'ordinary catalog keys are still carried');
 report.identity={carriedTmdb42WhenBHoldsItAsLetterboxdMember:false,carriedMemberKeyOfA:false,ordinaryCatalogKeysCarried:true};
}
console.log(JSON.stringify(report,null,1));
