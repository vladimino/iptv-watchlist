// AIR-1155 / ADR 0248 decision 13: what Finds and the coverage counts gain and lose when their showings are read by `film.id` instead of by storage key. One-purpose and read-only: every statement is
// a SELECT, nothing in the Worker imports it, and it goes with the bridge it compares. `node scripts/finds-parity.mjs` prints the statements, ready to run as they are (no bind); the output is counts
// only. The row verdict is the resolver twin of scripts/availability-parity.mjs (its CTE); run its VETO query first, because these statements assume no vetoed survivor.
import {pathToFileURL} from 'node:url';
import {CTE,VETO_SQL} from './availability-parity.mjs';

const RUN='(SELECT programme_run_id FROM published_epg_authority WHERE id=1)';
const bound=sql=>sql.replace('SELECT ?,?,?',()=>'SELECT '+RUN+",'[]','[]'");
const NOW="(CAST(strftime('%s','now') AS INTEGER)*1000)";
const WINDOW=a=>`${a}.st>${NOW}-259200000 AND ${a}.st<${NOW}+86400000`;
// The trusted movie ids of each Film, the programme's members with the movie id the completed programme names (the old reading of their shows), and the two readings of every slot in the window.
const BASE=CTE.replace('SELECT ?,?,?',()=>'SELECT '+RUN+",'[]','[]'")
+`,mv AS MATERIALIZED (SELECT film_id s,value n FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0),
doc AS MATERIALIZED (SELECT group_concat(payload_json,'') body FROM (SELECT payload_json FROM published_epg_document WHERE programme_run_id=${RUN} AND kind='programme' ORDER BY ordinal)),
mem AS MATERIALIZED (SELECT json_extract(j.value,'$.id') f,CAST(json_extract(j.value,'$.tmdbId') AS TEXT) n FROM doc,json_each(doc.body,'$.films') j),
old AS MATERIALIZED (SELECT substr(rw.f,6) n,rw.ch,rw.st,rw.disc FROM rw WHERE rw.disc AND rw.f GLOB 'tmdb_[1-9]*' AND ${WINDOW('rw')} UNION SELECT mem.n,rw.ch,rw.st,rw.disc FROM rw JOIN mem ON mem.f=rw.f WHERE mem.n IS NOT NULL AND ${WINDOW('rw')}),
new AS MATERIALIZED (SELECT mv.n,rw.ch,rw.st,rw.disc FROM rw JOIN mv ON mv.s=rw.ns WHERE rw.cls='attached' AND ${WINDOW('rw')})`;
// Why a slot of the old reading is not in the new one under the same movie id, or why a slot is new.
const CAUSES=`,lost AS (SELECT o.n,o.ch,o.st,CASE WHEN rw.cls<>'attached' THEN rw.cls||':'||IFNULL(rw.reason,'') WHEN NOT EXISTS (SELECT 1 FROM mv WHERE mv.s=rw.ns) THEN 'film_has_no_movie_id' ELSE 'attached_to_film_with_other_movie_id' END cause FROM old o JOIN rw ON rw.ch=o.ch AND rw.st=o.st WHERE NOT EXISTS (SELECT 1 FROM new x WHERE x.n=o.n AND x.ch=o.ch AND x.st=o.st)),
gained AS (SELECT x.n,x.ch,x.st,CASE WHEN rw.f GLOB 'tmdb_[1-9]*' THEN CASE WHEN substr(rw.f,6)=x.n THEN 'same_key_not_read_before' ELSE 'stored_under_other_movie_key' END ELSE 'stored_under_letterboxd_key' END||CASE WHEN rw.disc THEN '' ELSE ':programme_row' END cause FROM new x JOIN rw ON rw.ch=x.ch AND rw.st=x.st WHERE NOT EXISTS (SELECT 1 FROM old o WHERE o.n=x.n AND o.ch=x.ch AND o.st=x.st))`;

// Finds: the page's own exclusions and floor, without its LIMIT, stale-version list and title suppression (those do not depend on how a show is read). `keyOld`/`keyNew` are the offered movie ids.
const excluded=n=>`(EXISTS (SELECT 1 FROM published_epg_member m WHERE m.programme_run_id=${RUN} AND (m.film_id='tmdb_'||${n} OR m.film_id IN (SELECT l.value FROM mv JOIN film_external_id l ON l.film_id=mv.s AND l.scheme='letterboxd' AND l.trusted=1 AND l.conflicting=0 WHERE mv.n=${n})))
 OR EXISTS (SELECT 1 FROM mv JOIN watchlist_film w ON w.film_id=mv.s WHERE mv.n=${n})
 OR EXISTS (SELECT 1 FROM personal_fact pf WHERE (pf.film_id='tmdb_'||${n} OR pf.film_id IN (SELECT e.film_id FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=${n} AND e.trusted=1)) AND ((pf.kind='watched' AND CAST(pf.value AS INTEGER)=1) OR (pf.kind='rating' AND pf.value IS NOT NULL))))`;
const offered=n=>`EXISTS (SELECT 1 FROM discovery_admission a WHERE a.state='current' AND a.film_id='tmdb_'||${n})
 AND EXISTS (SELECT 1 FROM mv JOIN film_prediction_pointer p ON p.film_id=mv.s AND p.state='present' JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE mv.n=${n} AND v.predicted_rating>=4 AND v.probability_4plus>=0.7 AND v.confidence<>'low')
 AND NOT ${excluded(n)}`;
const FINDS=`,fo AS MATERIALIZED (SELECT DISTINCT n FROM old WHERE disc AND ${offered('old.n')}),
fn AS MATERIALIZED (SELECT DISTINCT n FROM new WHERE disc AND ${offered('new.n')})`;

export const FINDS_FILMS_SQL=BASE+CAUSES+FINDS+`,u AS (SELECT n FROM fo UNION SELECT n FROM fn)
SELECT CASE WHEN u.n NOT IN (SELECT n FROM fn) THEN 'disappears' WHEN u.n NOT IN (SELECT n FROM fo) THEN 'appears' WHEN EXISTS (SELECT 1 FROM lost WHERE lost.n=u.n) AND EXISTS (SELECT 1 FROM gained WHERE gained.n=u.n) THEN 'shows_both' WHEN EXISTS (SELECT 1 FROM lost WHERE lost.n=u.n) THEN 'shows_fewer' WHEN EXISTS (SELECT 1 FROM gained WHERE gained.n=u.n) THEN 'shows_more' ELSE 'same' END outcome,COUNT(*) films FROM u GROUP BY 1 ORDER BY 1`;
export const FINDS_CAUSES_SQL=BASE+CAUSES+FINDS+`,u AS (SELECT n FROM fo UNION SELECT n FROM fn)
SELECT 'lost' side,cause,COUNT(*) slots,COUNT(DISTINCT n) films FROM lost WHERE n IN (SELECT n FROM u) GROUP BY cause UNION ALL SELECT 'gained',cause,COUNT(*),COUNT(DISTINCT n) FROM gained WHERE n IN (SELECT n FROM u) GROUP BY cause ORDER BY 1,2`;
// Coverage: the counted Films are the current catalog and the programme's members, by movie id; "in the window" is what moves between windowFilmsTotal and cacheOffWindowTotal.
const UNIVERSE=`,uni AS MATERIALIZED (SELECT substr(film_id,6) n FROM discovery_admission WHERE state='current' AND film_id GLOB 'tmdb_[1-9]*' UNION SELECT n FROM mem WHERE n IS NOT NULL),
ho AS MATERIALIZED (SELECT DISTINCT n FROM old WHERE n IN (SELECT n FROM uni)),
hn AS MATERIALIZED (SELECT DISTINCT n FROM new WHERE n IN (SELECT n FROM uni))`;
const HAS_PREDICTION=n=>`EXISTS (SELECT 1 FROM mv JOIN film_prediction_pointer p ON p.film_id=mv.s AND p.state='present' WHERE mv.n=${n})`;
export const COVERAGE_SQL=BASE+UNIVERSE+`SELECT (SELECT COUNT(*) FROM uni) films,(SELECT COUNT(*) FROM ho) inWindowOld,(SELECT COUNT(*) FROM hn) inWindowNew,
(SELECT COUNT(*) FROM ho WHERE n NOT IN (SELECT n FROM hn)) leaveWindow,(SELECT COUNT(*) FROM ho WHERE n NOT IN (SELECT n FROM hn) AND ${HAS_PREDICTION('ho.n')}) leaveWindowWithPrediction,
(SELECT COUNT(*) FROM hn WHERE n NOT IN (SELECT n FROM ho)) enterWindow,(SELECT COUNT(*) FROM hn WHERE n NOT IN (SELECT n FROM ho) AND ${HAS_PREDICTION('hn.n')}) enterWindowWithPrediction`;
export const COVERAGE_CAUSES_SQL=BASE+CAUSES+UNIVERSE+`SELECT 'leaves' side,cause,COUNT(DISTINCT n) films FROM lost WHERE n IN (SELECT n FROM ho) AND n NOT IN (SELECT n FROM hn) GROUP BY cause UNION ALL SELECT 'enters',cause,COUNT(DISTINCT n) FROM gained WHERE n IN (SELECT n FROM hn) AND n NOT IN (SELECT n FROM ho) GROUP BY cause ORDER BY 1,2`;
// The measurement is valid only on a replayed pinned run (no carried rows) of an open D1 marker.
export const PIN_SQL=`SELECT mode,cutover,generation,(SELECT discovery_replayed_at FROM published_epg_generation g WHERE g.programme_run_id=a.programme_run_id) replayedAt,(SELECT COUNT(*) FROM published_epg_show s WHERE s.programme_run_id=a.programme_run_id) rows FROM published_epg_authority a WHERE id=1`;

export const STATEMENTS=[['pin',PIN_SQL],['vetoes',bound(VETO_SQL)],['findsFilms',FINDS_FILMS_SQL],['findsCauses',FINDS_CAUSES_SQL],['coverage',COVERAGE_SQL],['coverageCauses',COVERAGE_CAUSES_SQL]];
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)for(const [name,sql] of STATEMENTS)console.log('-- '+name+'\n'+sql+';\n');
