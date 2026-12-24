// AIR-852 / ADR 0248 decision 13 (E4): the pinned availability parity report of ONE published generation. A one-purpose, read-only tool: nothing in the Worker imports it, it adds no route, table,
// flag or scheduler, every statement is a SELECT, and the bridge retirement (E6, AIR-858) deletes it together with the legacy paths it compares.
//
// It answers, for every row of the pinned run: is the row attached, unattached, stale or reference-less, and does the new relation give the row to the same surviving Film as the two legacy paths do?
//   path `aggregate`  the FilmAggregate storage-id bridge: `published_epg_show.film_id` is an authorized alias (the lid itself or `tmdb_<n>`) of the Film (src/film-aggregate.js `aliases`);
//   path `document`   the TMDB-keyed bridges (Worker `completedShowsByTmdb` / `withCompletedShows`, enrichment, predictions, Admin): the TMDB id of the sealed programme document for a member, else `tmdb_<n>`.
// The run has one row per (channel, start), so a row is a slot; a duplicate slot makes the report invalid.
//
// The SQL is a set-wise twin of `resolveFilmIdentityBatch` (redirect chain, unsettled/competing claims, active retirements, fan-out, the 8-alias cap) because a per-Film resolver read of a whole run is
// thousands of statements. It is a REPORT, never an authority: tests/availability-parity.mjs proves it equal to the resolver and to `readAvailabilityByFilm` on the real schema. The AIR-624 pair veto is not
// rewritten: VETO_SQL returns the ledger rows of every pair that has any non-assert row (a pair of asserts alone cannot be vetoed) and `vetoesOf` judges them with `classifyClaimLedger`.
import {classifyClaimLedger} from '../src/claim-ledger-veto.js';

// Binds of CTE, in order: the run, member keys [[film_id, document tmdbId|null], ...], vetoed survivors [[film.id, reason], ...].
export const CTE=`WITH RECURSIVE p(run,m,x) AS (SELECT ?,?,?),
g AS MATERIALIZED (SELECT s.film_id f,s.channel_id ch,s.start_ms st,s.basis b,s.source_lid l,s.source_tmdb t,s.canonical_film_id c FROM p JOIN published_epg_show s ON s.programme_run_id=p.run),
m AS MATERIALIZED (SELECT json_extract(j.value,'$[0]') f,json_extract(j.value,'$[1]') t FROM p,json_each(p.m) j),
x AS MATERIALIZED (SELECT json_extract(j.value,'$[0]') s,json_extract(j.value,'$[1]') r FROM p,json_each(p.x) j),
a AS MATERIALIZED (SELECT DISTINCT g.f,m.f IS NOT NULL mem,CASE WHEN g.f GLOB 'tmdb_[1-9]*' THEN 'tmdb' ELSE 'letterboxd' END sc,CASE WHEN g.f GLOB 'tmdb_[1-9]*' THEN substr(g.f,6) ELSE g.f END v,CASE WHEN m.f IS NOT NULL THEN m.t WHEN g.f GLOB 'tmdb_[1-9]*' THEN substr(g.f,6) END t FROM g LEFT JOIN m ON m.f=g.f),
k AS MATERIALIZED (SELECT 'letterboxd' sc,l v FROM g WHERE l IS NOT NULL UNION SELECT 'tmdb',t FROM g WHERE t IS NOT NULL UNION SELECT sc,v FROM a UNION SELECT 'tmdb',t FROM a WHERE t IS NOT NULL),
ret AS MATERIALIZED (SELECT DISTINCT movie_id v FROM tmdb_retirement_decision d WHERE kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision n WHERE n.supersedes_seq=d.seq)),
kc AS MATERIALIZED (SELECT k.sc,k.v,COUNT(e.film_id) n,TOTAL(e.trusted=1 AND e.conflicting=0) own,TOTAL(e.conflicting) cf,MAX(CASE WHEN e.trusted=1 AND e.conflicting=0 THEN e.film_id END) o FROM k LEFT JOIN film_external_id e ON e.scheme=k.sc AND e.value=k.v GROUP BY k.sc,k.v),
ids AS (SELECT c id FROM g WHERE c IS NOT NULL UNION SELECT o FROM kc WHERE o IS NOT NULL),
chain(id,cur,d) AS (SELECT id,id,0 FROM ids UNION ALL SELECT h.id,r.to_film_id,h.d+1 FROM chain h JOIN film_redirect r ON r.from_id=h.cur WHERE h.d<9),
sv AS MATERIALIZED (SELECT id,cur s,MAX(d) d FROM chain GROUP BY id),
met AS (SELECT id,cur f FROM chain UNION SELECT sv.id,o.film_id FROM sv JOIN film_external_id e ON e.film_id=sv.s JOIN film_external_id o ON o.scheme=e.scheme AND o.value=e.value),
fan AS MATERIALIZED (SELECT met.id,COUNT(DISTINCT met.f) nf,COUNT(e.film_id) nc FROM met LEFT JOIN film_external_id e ON e.film_id=met.f GROUP BY met.id),
oc AS MATERIALIZED (SELECT z.s,e.scheme sc,e.value v,e.trusted=1 AND e.conflicting=0 ok,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.film_id<>z.s) comp FROM (SELECT DISTINCT s FROM sv) z JOIN film_external_id e ON e.film_id=z.s LEFT JOIN ret ON e.scheme='tmdb' AND ret.v=e.value WHERE e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND ret.v IS NULL),
bad AS MATERIALIZED (SELECT s,CASE WHEN MIN(ok)=0 THEN 'unsettled_claim' ELSE 'competing_owner' END r FROM oc WHERE ok=0 OR comp=1 GROUP BY s),
au AS MATERIALIZED (SELECT s,sc,v FROM (SELECT s,sc,v,ROW_NUMBER() OVER (PARTITION BY s,sc ORDER BY v) rn FROM oc WHERE ok=1 AND comp=0) WHERE rn<=8),
vd AS MATERIALIZED (SELECT sv.id,sv.s,CASE WHEN sv.d>8 THEN 'redirect_cycle' WHEN fan.nf>16 OR fan.nc>64 THEN 'identity_fanout' WHEN film.id IS NULL THEN 'film_absent' ELSE bad.r END r,x.r vr FROM sv JOIN fan ON fan.id=sv.id LEFT JOIN film ON film.id=sv.s LEFT JOIN bad ON bad.s=sv.s LEFT JOIN x ON x.s=sv.s),
kv AS MATERIALIZED (SELECT kc.sc,kc.v,vd.s,vd.vr,CASE WHEN ret.v IS NOT NULL THEN 'tmdb_retired' WHEN kc.n=0 THEN 'reference_absent' WHEN kc.own=0 AND kc.cf=0 THEN 'untrusted_only' WHEN kc.n>kc.own OR kc.own>1 THEN 'competing_owner' WHEN vd.r IS NOT NULL THEN vd.r WHEN au.v IS NULL THEN 'reference_not_authorized' END r FROM kc LEFT JOIN ret ON kc.sc='tmdb' AND ret.v=kc.v LEFT JOIN vd ON vd.id=kc.o LEFT JOIN au ON au.s=vd.s AND au.sc=kc.sc AND au.v=kc.v),
rw AS MATERIALIZED (SELECT g.f,g.ch,g.st,g.b='discovery' disc,a.mem,vd.s ns,a.t dt,ka.s las,ka.r lar,kd.s lds,kd.r ldr,
 a.mem=0 AND da.film_id IS NULL wide,
 CASE WHEN g.l IS NULL AND g.t IS NULL THEN 'reference_less' WHEN g.c IS NULL THEN 'unattached' WHEN vd.r IS NOT NULL OR vd.vr IS NOT NULL OR (g.l IS NOT NULL AND al.v IS NULL) OR (g.t IS NOT NULL AND at.v IS NULL) THEN 'stale' ELSE 'attached' END cls,
 CASE WHEN g.l IS NULL AND g.t IS NULL THEN 'reference_less' WHEN g.c IS NULL THEN COALESCE(kl.r,kl.vr,kt.r,kt.vr,CASE WHEN kl.s<>kt.s THEN 'reference_disagreement' END,'awaiting_binder') ELSE COALESCE(vd.r,vd.vr,CASE WHEN (g.l IS NOT NULL AND al.v IS NULL) OR (g.t IS NOT NULL AND at.v IS NULL) THEN 'reference_not_authorized' END) END reason
 FROM g JOIN a ON a.f=g.f LEFT JOIN vd ON vd.id=g.c LEFT JOIN au al ON al.s=vd.s AND al.sc='letterboxd' AND al.v=g.l LEFT JOIN au at ON at.s=vd.s AND at.sc='tmdb' AND at.v=g.t
 LEFT JOIN kv kl ON kl.sc='letterboxd' AND kl.v=g.l LEFT JOIN kv kt ON kt.sc='tmdb' AND kt.v=g.t LEFT JOIN kv ka ON ka.sc=a.sc AND ka.v=a.v LEFT JOIN kv kd ON kd.sc='tmdb' AND kd.v=a.t LEFT JOIN discovery_admission da ON da.film_id=g.f),
z AS MATERIALIZED (SELECT 'aggregate' path,disc,mem,wide,cls,reason,CASE WHEN lar IS NULL THEN las END leg,lar lr,CASE WHEN cls='attached' THEN ns END nw FROM rw UNION ALL SELECT 'document',disc,mem,wide,cls,reason,CASE WHEN ldr IS NULL THEN lds END,CASE WHEN dt IS NULL THEN 'no_document_tmdb' ELSE ldr END,CASE WHEN cls='attached' THEN ns END FROM rw)
`;

// One line per (path, basis, membership, class, reason, legacy key reason, outcome). `outcome`: same | new | withheld (a legacy answer whose row is not attached, with the recorded reason) | other_film | none.
export const ROWS_SQL=CTE+`SELECT path,disc,mem,wide,cls,reason,lr AS legacyReason,CASE WHEN leg IS nw AND nw IS NOT NULL THEN 'same' WHEN leg IS NULL AND nw IS NOT NULL THEN 'new' WHEN leg IS NOT NULL AND nw IS NULL THEN 'withheld' WHEN leg IS NOT NULL THEN 'other_film' ELSE 'none' END AS outcome,COUNT(*) AS rows FROM z GROUP BY 1,2,3,4,5,6,7,8 ORDER BY 1,2,3,4,5,6,7,8`;
// The same comparison folded per surviving Film: `overCap` counts Films with more than 50 rows (AVAILABILITY_READ_PER_FILM_MAX = the legacy CURRENT_SHOWS_MAX).
export const FILMS_SQL=CTE+`SELECT path,CASE WHEN l=0 THEN 'new_film' WHEN h<l THEN CASE WHEN n=0 THEN 'lost' ELSE 'partly_lost' END WHEN n=l THEN 'same' ELSE 'same_plus_new' END AS outcome,COUNT(*) AS films,SUM(l) AS legacySlots,SUM(n) AS newSlots,SUM(n>50) AS overCap,MAX(n) AS maxSlots FROM (SELECT path,film,SUM(l) l,SUM(n) n,SUM(h) h FROM (SELECT path,leg film,1 l,0 n,leg IS nw h FROM z WHERE leg IS NOT NULL UNION ALL SELECT path,nw,0,1,0 FROM z WHERE nw IS NOT NULL) GROUP BY path,film) GROUP BY 1,2 ORDER BY 1,2`;
// Every ledger row of every (lid, movie) pair of a survivor that has at least one non-assert row.
export const VETO_SQL=CTE+`SELECT w.s AS survivor,w.lid,w.tmdb,e.seq,e.evidence_key,e.polarity,e.route,e.method,e.source_root,e.scope_evidence_key,e.supersedes_key,e.origin,e.source_scope FROM (SELECT l.s,l.v lid,t.v tmdb FROM oc l JOIN oc t ON t.s=l.s AND t.sc='tmdb' AND t.ok=1 AND t.comp=0 WHERE l.sc='letterboxd' AND l.ok=1 AND l.comp=0) w CROSS JOIN film_identity_evidence e ON e.subject_kind='letterboxd_lid' AND e.subject_value=w.lid AND e.relation='same_work' AND e.object_kind='tmdb_movie' AND e.object_value=w.tmdb WHERE EXISTS (SELECT 1 FROM film_identity_evidence n WHERE n.subject_kind='letterboxd_lid' AND n.subject_value=w.lid AND n.relation='same_work' AND n.object_kind='tmdb_movie' AND n.object_value=w.tmdb AND n.polarity<>'asserts') ORDER BY w.s,w.lid,w.tmdb,e.seq`;
// The identity state behind the answer, one text line per fact: the claims and redirects of every Film the verdicts met. Hashed by the caller, never stored.
export const IDENTITY_SQL=CTE+`SELECT 'v|'||id||'|'||s||'|'||IFNULL(r,'') AS line FROM vd UNION SELECT 'c|'||e.film_id||'|'||e.scheme||'|'||e.value||'|'||e.trusted||'|'||e.conflicting FROM (SELECT DISTINCT f FROM met) q JOIN film_external_id e ON e.film_id=q.f ORDER BY 1`;
// The authority, the Film/Person marker, the replay mark (NULL would make the legacy completed read carry an older run, ADR 0267), the slot invariant and the two append-only ledgers. Binds: the run, four times.
export const PIN_SQL=`SELECT (SELECT json_array(COUNT(*),MAX(mode),MAX(cutover),MAX(programme_run_id),MAX(generation)) FROM published_epg_authority WHERE id=1) AS authority,(SELECT json_array(COUNT(*),MAX(mode),MAX(cutover),MAX(generation)) FROM film_person_authority WHERE id=1) AS filmPerson,(SELECT discovery_replayed_at FROM published_epg_generation WHERE programme_run_id=?) AS replayedAt,(SELECT COUNT(*) FROM published_epg_show WHERE programme_run_id=?) AS total,(SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show WHERE programme_run_id=? GROUP BY channel_id,start_ms HAVING COUNT(*)>1)) AS duplicateSlots,(SELECT json_array(COUNT(*),MAX(seq)) FROM film_identity_evidence) AS evidence,(SELECT json_array(COUNT(*),MAX(seq)) FROM tmdb_retirement_decision) AS retirements,(SELECT COUNT(*) FROM published_epg_member WHERE programme_run_id=? AND kind='programme') AS members`;
// A keyset page of the rows for the row fingerprint and the document check. Binds: the run, after film_id, after channel_id, after start_ms, limit.
export const SLOTS_SQL=`SELECT film_id,channel_id,start_ms,end_ms,basis,source_lid,source_tmdb,canonical_film_id FROM published_epg_show WHERE programme_run_id=? AND (film_id,channel_id,start_ms)>(?,?,?) ORDER BY film_id,channel_id,start_ms LIMIT ?`;
export const DOCUMENT_SQL=`SELECT ordinal,payload_json FROM published_epg_document WHERE programme_run_id=? AND kind='programme' ORDER BY ordinal`;

const sha=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');

// The vetoed survivors [[film.id, reason]] of the VETO_SQL rows, judged by the one shared reduction in identity mode (as the resolver does).
export function vetoesOf(rows){
 const pairs=new Map();
 for(const row of rows){const key=JSON.stringify([row.survivor,row.lid,row.tmdb]);pairs.set(key,[...(pairs.get(key)||[]),row]);}
 const out=new Map();
 for(const [key,list] of pairs){const veto=classifyClaimLedger(list,{mode:'identity'});if(veto)out.set(JSON.parse(key)[0],veto.reason);}
 return [...out].sort();
}

// One pass over the pinned run. `query(sql, params)` returns the rows of one read-only statement; `judge(rows)` the vetoed survivors. Returns aggregates and digests only.
export async function runParity(query,run,{judge=vetoesOf,page=5000}={}){
 const pin=async()=>(await query(PIN_SQL,[run,run,run,run]))[0];
 const document=async()=>{
  const films=JSON.parse((await query(DOCUMENT_SQL,[run])).map(row=>row.payload_json).join('')).films,slots=new Set();
  for(const film of films)for(const show of film.shows||[])slots.add(film.id+'|'+show.channelId+'|'+Number(show.start??show.startMs));
  return {members:films.map(film=>[String(film.id),film.tmdbId==null?null:String(film.tmdbId)]),slots};
 };
 const slots=async()=>{
  const out=[];let at=['','',-1];
  for(;;){const rows=await query(SLOTS_SQL,[run,...at,page]);out.push(...rows);if(rows.length<page)return out;const last=rows[rows.length-1];at=[last.film_id,last.channel_id,last.start_ms];}
 };
 const capture=async()=>{
  const head=await pin(),doc=await document(),rows=await slots(),base=[run,JSON.stringify(doc.members)];
  const ledger=await query(VETO_SQL,[...base,'[]']),identity=await query(IDENTITY_SQL,[...base,'[]']);
  const token={...head,rows:await sha(JSON.stringify(rows)),identity:await sha(JSON.stringify(identity)),ledger:await sha(JSON.stringify(ledger)),document:await sha(JSON.stringify([doc.members,[...doc.slots].sort()]))};
  return {token,doc,rows,ledger,base,identityLines:identity.length};
 };
 const before=await capture();
 const vetoed=await judge(before.ledger),binds=[...before.base,JSON.stringify(vetoed)];
 const lines=await query(ROWS_SQL,binds),films=await query(FILMS_SQL,binds);
 const after=(await capture()).token;
 const sealed=before.rows.filter(row=>row.basis!=='discovery').map(row=>row.film_id+'|'+row.channel_id+'|'+row.start_ms);
 const documentCheck={documentSlots:before.doc.slots.size,sealedRows:sealed.length,missingRows:before.doc.slots.size-sealed.filter(key=>before.doc.slots.has(key)).length,extraRows:sealed.filter(key=>!before.doc.slots.has(key)).length};
 return {...foldParity({run,before:before.token,after,lines,films,documentCheck}),films,lines,documentCheck,vetoed:vetoed.length,ledgerRows:before.ledger.length,identityLines:before.identityLines};
}

// The pure verdict of one pass. `invalid` lists every reason the report does not count (decision 13); `regressions` every legacy answer that has no equal new answer and no recorded reason.
export function foldParity({run,before,after,lines,films,documentCheck}){
 const sum=(list,pick)=>list.reduce((total,line)=>total+(pick(line)?Number(line.rows):0),0);
 const of=path=>lines.filter(line=>line.path===path),classes={};
 for(const line of of('aggregate')){const key=line.cls==='attached'?'attached':line.cls==='reference_less'?'reference_less':line.cls+':'+line.reason;classes[key]=(classes[key]||0)+Number(line.rows);}
 const paths={};
 for(const path of ['aggregate','document'])paths[path]=Object.fromEntries(['same','new','withheld','other_film','none'].map(outcome=>[outcome,sum(of(path),line=>line.outcome===outcome)]));
 const authority=JSON.parse(before.authority),filmPerson=JSON.parse(before.filmPerson),total=Number(before.total);
 const moved=Object.keys(before).filter(key=>before[key]!==after[key]);
 const invalid=[
  ...(authority[0]===1&&authority[1]==='d1'&&authority[2]==='open'&&authority[3]===run?[]:['authority']),
  ...(filmPerson[0]===1&&filmPerson[1]==='d1'&&filmPerson[2]==='open'?[]:['film_person_marker']),
  ...(before.replayedAt?[]:['replay_not_complete']),
  ...(Number(before.duplicateSlots)===0?[]:['duplicate_slots']),
  ...(total>0&&['aggregate','document'].every(path=>sum(of(path),()=>true)===total)?[]:['skipped_rows']),
  ...(sum(of('aggregate'),line=>line.cls==='reference_less')===0?[]:['reference_less_rows']),
  ...(documentCheck.missingRows===0&&documentCheck.extraRows===0?[]:['document_rows_differ']),
  ...(moved.length?['pin_moved']:[]),
 ];
 // `withheld` always carries the reason of its class, so it is explained; it still blocks a silent switch and is listed. A row given to another Film is never explained.
 const regressions=lines.filter(line=>line.outcome==='other_film'||(line.outcome==='withheld'&&(!line.reason||line.reason==='awaiting_binder')));
 return {run,valid:invalid.length===0,invalid,moved,total,classes,paths,regressions,pass:invalid.length===0&&regressions.length===0,before,after};
}
