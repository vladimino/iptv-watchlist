// AIR-976 (ADR 0265, Proposed). Offline measurement on the real migration chain: the current Finds page SQL against the carry-over variant, with an empty, a partly
// filled and a complete pinned run B over a previous run A of about 7 000 discovery slots. Usage: node scripts/air-976-carry-over-measure.mjs
// Local SQLite only. It reads no production state and writes only a temporary database. Times are local stand-in times, not D1 times; the plans and row counts are the evidence.
import {DatabaseSync} from 'node:sqlite';
import * as PublishedEpg from '../src/published-epg.js';
import {migrated,sql} from '../tests/prediction-d1-flow-lib.mjs';

const hour=3600000,now=Date.now(),from=now-72*hour,to=now+24*hour,SLOTS=7000,FILMS=5000;
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const file=migrated(),q=v=>"'"+String(v).replace(/'/g,"''")+"'";
sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(A)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),(${q(B)},'published','2026-12-20T15:00:00Z','x','2026-12-20T15:00:00Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(B)},generation=2,watchlist_generation=2`);
const slot=(run,n,basis,filmId)=>`(${q(run)},${q(filmId)},${q('c-'+(n%60))},${from+Math.floor((n*7919)%(96*60))*60000+n},${from+Math.floor((n*7919)%(96*60))*60000+n+2*hour},${q('Ch'+(n%60))},${q(basis)},'slot')`;
const film=n=>'tmdb_'+(1000+(n%FILMS));
const rows=[],pointers=[];
for(let n=0;n<SLOTS;n++)rows.push(slot(A,n,'discovery',film(n)));
for(let n=0;n<FILMS;n++)pointers.push(`(${q('tmdb_'+(1000+n))},${q('pv/'+n)},'sha','2026-12-20T00:00:00.000Z',${q(JSON.stringify({predictedRating:5-n/FILMS,probability4Plus:.9,confidence:'high',stale:false}))},${5-n/FILMS})`);
const insertShows=list=>{for(let i=0;i<list.length;i+=500)sql(file,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES '+list.slice(i,i+500).join(','));};
insertShows(rows);
for(let i=0;i<pointers.length;i+=500)sql(file,'INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES '+pointers.slice(i,i+500).join(','));
// B always has 400 title-match rows; 300 of them sit on a slot A also holds (a re-aired broadcast), 100 elsewhere.
const titleMatch=[];
for(let n=0;n<300;n++)titleMatch.push(slot(B,n,'title','tmdb_'+(9000+n)));
for(let n=0;n<100;n++)titleMatch.push(slot(B,SLOTS+n,'title','tmdb_'+(9300+n)));
insertShows(titleMatch);

const current=PublishedEpg.findsPageQuery({programmeRunId:B,from,to,now,minRating:4,minProbability:.7,limit:16});
const OLD="s.programme_run_id=? AND s.start_ms>? AND s.start_ms<?";
const OCC=alias=>`NOT EXISTS (SELECT 1 FROM published_epg_show o INDEXED BY published_epg_show_by_generation WHERE o.programme_run_id=? AND o.start_ms=${alias}.start_ms AND o.channel_id=${alias}.channel_id)`;
const NEW=`s.programme_run_id IN (?,?) AND (s.programme_run_id=? OR ${OCC('s')}) AND s.start_ms>? AND s.start_ms<?`;
if(!current.sql.includes(OLD))throw new Error('page SQL shape changed');
const candidate=(carry)=>({sql:current.sql.replace(OLD,NEW),params:[B,carry,B,B,from,to,...current.params.slice(3)]});
const shows="SELECT film_id,channel_id,channel,start_ms,end_ms,match_reason FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' AND start_ms>? AND start_ms<? AND film_id IN (SELECT value FROM json_each(?)) ORDER BY start_ms,channel_id,film_id";
const showsNew="SELECT s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.match_reason FROM published_epg_show s WHERE s.programme_run_id IN (?,?) AND s.basis='discovery' AND (s.programme_run_id=? OR "+OCC('s')+") AND s.start_ms>? AND s.start_ms<? AND s.film_id IN (SELECT value FROM json_each(?)) ORDER BY s.start_ms,s.channel_id,s.film_id";
const assigned="SELECT film_id,channel_id,channel,start_ms,end_ms,match_reason FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' ORDER BY start_ms,channel_id,film_id";
const assignedNew="SELECT s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.match_reason FROM published_epg_show s WHERE s.programme_run_id IN (?,?) AND s.basis='discovery' AND (s.programme_run_id=? OR "+OCC('s')+") ORDER BY s.start_ms,s.channel_id,s.film_id";
const report={slotsInA:SLOTS,titleMatchInB:titleMatch.length,variants:{}};
// The replay assigns the same broadcasts A held (same channel and start), after the 300 that title-match rows hold.
const fillB=count=>{sql(file,`DELETE FROM published_epg_show WHERE programme_run_id=${q(B)} AND basis='discovery'`);const list=[];for(let n=0;n<count;n++)list.push(slot(B,300+n,'discovery',film(300+n)));insertShows(list);};
// The statements are fed the B slots through a second handle after insertShows used the CLI; reopen to see them.
for(const [name,count,carry] of [['B empty',0,A],['B partly filled (3500)',3500,A],['B complete (7000), carry-over off',7000,null]]){
 fillB(count);
 const d=new DatabaseSync(file);
 const run=(statement,params)=>{const stmt=d.prepare(statement);const t=[];let out;for(let i=0;i<15;i++){const s=performance.now();out=stmt.all(...params);t.push(performance.now()-s);}t.sort((a,b)=>a-b);return {rows:out.length,ms:+t[7].toFixed(2),out};};
 const planOf=(statement,params)=>d.prepare('EXPLAIN QUERY PLAN '+statement).all(...params).map(r=>r.detail).join(' | ');
 const cand=candidate(carry);
 const base=run(current.sql,current.params),next=run(cand.sql,cand.params);
 const ids=JSON.stringify(next.out.map(r=>r.film_id));
 const idsOld=JSON.stringify(base.out.map(r=>r.film_id));
 const sBase=run(shows,[B,from,to,idsOld]),sNext=run(showsNew,[B,carry,B,B,from,to,ids]);
 const aBase=run(assigned,[B]),aNext=run(assignedNew,[B,carry,B,B]);
 report.variants[name]={page:{current:{rows:base.rows,ms:base.ms},carryOver:{rows:next.rows,ms:next.ms}},shows:{current:{rows:sBase.rows,ms:sBase.ms},carryOver:{rows:sNext.rows,ms:sNext.ms}},catalogFilmsRows:{current:{rows:aBase.rows,ms:aBase.ms},carryOver:{rows:aNext.rows,ms:aNext.ms}},
  plans:name==='B empty'?{page:planOf(cand.sql,cand.params),shows:planOf(showsNew,[B,carry,B,B,from,to,ids]),assigned:planOf(assignedNew,[B,carry,B,B]),currentPage:planOf(current.sql,current.params)}:undefined};
 d.close();
}
console.log(JSON.stringify(report,null,1));
