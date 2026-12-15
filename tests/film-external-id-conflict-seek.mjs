// AIR-946 O3. The identity-proof conflict read must seek the asked (scheme, value) keys.
// The previous join started at every scheme entry of film_external_id_by_scheme_value.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {IDENTITY_PROOF_STATEMENTS} from '../src/canonical-catalog-reader.js';

const OLD="SELECT e.film_id AS owner,o.film_id AS other FROM film_external_id e INNER JOIN film_external_id o ON o.scheme=e.scheme AND o.value=e.value AND (o.film_id<>e.film_id OR o.trusted<>1 OR o.conflicting<>0) WHERE e.scheme IN ('tmdb','letterboxd') AND e.trusted=1 AND e.conflicting=0 AND e.film_id IN (SELECT value FROM json_each(?1))";
const NEW=IDENTITY_PROOF_STATEMENTS.other.replaceAll('?', '?1');

function run(sql){
 const r=spawnSync('sqlite3',[':memory:'],{input:'.stats on\n'+sql,encoding:'utf8',maxBuffer:1<<26});
 if(r.status!==0)throw new Error(r.stderr||r.stdout);
 const text=r.stdout;
 const steps=[...text.matchAll(/Virtual Machine Steps:\s+(\d+)/g)].map(m=>Number(m[1]));
 const full=[...text.matchAll(/Fullscan Steps:\s+(\d+)/g)].map(m=>Number(m[1]));
 const rows=text.split('\n').filter(line=>line.startsWith('ROW ')).map(line=>line.slice(4));
 return {rows,steps:steps.at(-1),full:full.at(-1),text};
}

const build=`
CREATE TABLE film_external_id (
 film_id TEXT NOT NULL, scheme TEXT NOT NULL, value TEXT NOT NULL,
 trusted INTEGER NOT NULL, conflicting INTEGER NOT NULL,
 PRIMARY KEY (film_id,scheme,value)
);
CREATE UNIQUE INDEX film_external_id_one_trusted ON film_external_id(scheme,value) WHERE trusted=1 AND conflicting=0;
CREATE INDEX film_external_id_by_scheme_value ON film_external_id (scheme, value);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000)
INSERT INTO film_external_id(film_id,scheme,value,trusted,conflicting)
SELECT 'film:tmdb:'||i,'tmdb',CAST(i AS TEXT),1,0 FROM n
UNION ALL SELECT 'film:tmdb:'||i,'letterboxd','L'||i,1,0 FROM n
UNION ALL SELECT 'film:tmdb:8','letterboxd','L7',0,1
UNION ALL SELECT 'film:tmdb:9','tmdb','7',0,0
UNION ALL SELECT 'film:tmdb:10','imdb','tt10',0,1;
`;
const ids=JSON.stringify([...Array(80)].map((_,i)=>'film:tmdb:'+(i+1)));
const ask=sql=>`SELECT 'ROW '||owner||' '||other FROM (${sql}) ORDER BY 1;`;
const lit="'"+ids.replaceAll("'","''")+"'";
const before=run(build+ask(OLD).replaceAll('?1', lit));
const after=run(build+ask(NEW).replaceAll('?1', lit));
assert.deepEqual(after.rows,before.rows);
assert.deepEqual(after.rows,['film:tmdb:7 film:tmdb:8','film:tmdb:7 film:tmdb:9']);
assert.ok(after.steps<before.steps/20,`scoped seek is cheaper on 8,003 claim rows: ${before.steps} -> ${after.steps}`);
assert.equal(after.full,0);

const plan=run(build+`EXPLAIN QUERY PLAN ${NEW};`.replaceAll('?1', lit));
const text=plan.text;
assert.match(text,/film_external_id_by_scheme_value/);
assert.match(text,/scheme=\? AND value=\?/);
assert.doesNotMatch(text,/SEARCH o USING INDEX film_external_id_by_scheme_value \(scheme=\?\)/);
