// AIR-1184 (ADR 0309). The trigger-maintained Person counts over the real migrated D1 schema (to 111) plus the staged carrier: after random writes of every watched table the
// stored flags and totals equal a full recount; the backfill is resumable and idempotent; drift is detected and repaired; no number is answered before the schema and
// the backfill; the rows the triggers write are bounded; no later migration may drop a watched table without recreating its triggers.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import * as Counts from '../src/person-footer-counts.js';
import {run} from '../scripts/person-footer-counts.mjs';

const carrier=fs.readFileSync('migrations/staged/person-footer-counts.sql','utf8');
const file=migrated(111),copy=file.replace(/\.sqlite$/,'-footer-counts.sqlite');fs.copyFileSync(file,copy);
// The sqlite3 CLI, not node:sqlite, which CI's Node 20 does not have. Foreign keys are off, as in a fresh connection.
const sqlite=(sql,json)=>{const out=sqliteSync([...(json?['-json']:[]),'-bail',copy],{input:sql,encoding:'utf8',maxBuffer:1<<26});if(out.status!==0)throw new Error(out.stderr);return out.stdout;};
const literal=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replaceAll("'","''")+"'";
const bound=(sql,params)=>{let i=0;return sql.replace(/\?/g,()=>literal(params[i++]));};
const rows=sql=>{const out=sqlite(sql.replace(/;\s*$/,'')+';',true).trim();return out?JSON.parse(out):[];};
const db={exec:sql=>{sqlite(sql.replace(/;\s*$/,'')+';');},prepare:sql=>({run:(...params)=>{db.exec(bound(sql,params));},all:()=>rows(sql),get:()=>rows(sql)[0]})};
// The writers' authority and membership fences are not the subject here: they are dropped so that any row can be written directly.
const at='2026-12-26T00:00:00.000Z',pid=i=>`person:tmdb_actor/${i}`,N=40;
for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='person_portrait_source'").all())db.exec(`DROP TRIGGER ${name}`);
const env={DB:{prepare:sql=>({first:async()=>db.prepare(sql).get()??null})}};
const all=sql=>db.prepare(sql).all();
const query=async sql=>{const parts=sql.split(';').filter(Boolean);for(const part of parts.slice(0,-1))db.exec(part);return all(parts.at(-1));};
const addPerson=i=>db.prepare('INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,1,?)').run(pid(i),`tmdb_actor/${i}`,at);

assert.equal(await Counts.readPersonFooterCounts(env),null,'before the schema there is no number');

let seed=7;const rnd=n=>{seed=(seed*48271)%2147483647;return seed%n;},pick=list=>list[rnd(list.length)];
const PARTS=['name','portrait'],SOURCES=['tmdb','wikidata','ai'],STATUSES=['due','complete','complete_with_gaps','not_applicable','needs_attention','deferred_repair'];
const REASONS=['upstream_cooldown','http_500',null];
const operations=[
 i=>db.prepare('INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,due_since,updated_at) VALUES (?,?,?,?,?,?)').run(pid(i),pick(PARTS),pick(SOURCES),pick(STATUSES),at,at),
 i=>db.prepare('UPDATE person_enrichment_state SET status=?,retry_at=?,reason=?,transport_streak=?,revision=revision+1 WHERE person_id=? AND part=? AND source=?').run(pick(STATUSES),rnd(3)?null:at,pick(REASONS),rnd(2),pid(i),pick(PARTS),pick(SOURCES)),
 i=>db.prepare('UPDATE person_enrichment_state SET reason=? WHERE person_id=?').run(pick(REASONS),pid(i)),
 i=>db.prepare('UPDATE person_enrichment_state SET transport_streak=? WHERE person_id=?').run(rnd(2),pid(i)),
 i=>db.prepare("INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES (?,'person','*','active',?,?,?)").run(pid(i),pick(['history','new']),at,at),
 i=>db.prepare("UPDATE person_enrichment_state SET cohort=? WHERE person_id=? AND part='person'").run(pick(['history','new']),pid(i)),
 i=>db.prepare("DELETE FROM person_enrichment_state WHERE person_id=? AND part='person'").run(pid(i)),
 i=>db.prepare("INSERT INTO person_enrichment_state (person_id,part,source,status,due_since,updated_at) VALUES (?,'name','ai',?,?,?) ON CONFLICT (person_id,part,source) DO UPDATE SET status=excluded.status").run(pid(i),pick(STATUSES),at,at),
 i=>db.prepare('DELETE FROM person_enrichment_state WHERE person_id=? AND part=?').run(pid(i),pick(PARTS)),
 i=>db.prepare('INSERT OR IGNORE INTO person_search_sort (person_id,sort_key,unnamed,indexed_partial) VALUES (?,?,0,0)').run(pid(i),'a'),
 i=>db.prepare('DELETE FROM person_search_sort WHERE person_id=?').run(pid(i)),
 i=>db.prepare("INSERT OR IGNORE INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name',?,?,?,?)").run(pick(['а','b']),pid(i),rnd(2),1+rnd(15)),
 i=>db.prepare('DELETE FROM person_search_term WHERE person_id=?').run(pid(i)),
 i=>db.prepare("INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,observed_at,updated_at) VALUES (?,?,?,'present','x',?,?) ON CONFLICT (record_id,source) DO UPDATE SET status='present',reference='x'").run(pid(rnd(N)),pid(i),pick(['tmdb','wikidata']),at,at),
 i=>db.prepare("UPDATE person_portrait_source SET status='absent',reference=NULL WHERE person_id=?").run(pid(i)),
 i=>db.prepare('UPDATE person_portrait_source SET person_id=? WHERE person_id=?').run(pid(rnd(N)),pid(i)),
 i=>db.prepare('DELETE FROM person_portrait_source WHERE person_id=?').run(pid(i)),
];
const indexed=i=>db.prepare('INSERT OR IGNORE INTO person_search_sort (person_id,sort_key,unnamed,indexed_partial) VALUES (?,?,0,0)').run(pid(i),'a');
const churn=count=>{for(let k=0;k<count;k++)pick(operations)(rnd(N));};
const recount=()=>all(`SELECT ${Counts.COLUMNS.map(c=>`COALESCE(SUM(${c}),0) AS ${c}`).join(',')} FROM person_footer_flags_now`)[0];
const stored=()=>all(`SELECT ${Counts.COLUMNS.join(',')} FROM person_footer_totals`)[0];

// Data that exists before the apply, then writes while the backfill is between pages.
for(let i=0;i<N;i++){addPerson(i);if(rnd(10))indexed(i);}
churn(600);
db.exec(carrier);
assert.equal(await Counts.readPersonFooterCounts(env),null,'before the backfill there is no number');
churn(100);
await run('backfill',{query,page:7,pauseMs:0,maxPages:2,log(){}});
assert.equal(await Counts.readPersonFooterCounts(env),null,'a partial backfill shows no number');
churn(200);
addPerson(N);indexed(N);
await run('backfill',{query,page:7,pauseMs:0,log(){}});
assert.deepEqual(stored(),recount(),'totals equal a full recount after the backfill');
assert.ok((await Counts.readPersonFooterCounts(env)).total>0);

// Every operation, checked against a recount as it goes.
for(let round=0;round<300;round++){churn(10);assert.deepEqual(stored(),recount(),'round '+round);}
for(const column of Counts.COLUMNS)assert.ok(recount()[column]>=0);
const clean=await run('check',{query,page:9,pauseMs:0,log(){}});
assert.equal(clean.driftedPersons,0);assert.ok(Object.values(clean.totalsDrift).every(v=>v===0));

// The rows one statement changes, its triggers' included (total_changes), and what SQL changes() says about it.
const cost=sql=>rows(`CREATE TEMP TABLE b AS SELECT total_changes() AS n;${sql};CREATE TEMP TABLE c AS SELECT changes() AS own,total_changes() AS n;SELECT c.n-b.n AS n,c.own AS own FROM b,c`)[0];
// A repeated page writes nothing (only the two scratch rows of the measurement itself).
db.exec("UPDATE person_footer_totals SET cursor=''");
const scratch=cost('SELECT 1 WHERE 0').n;
assert.equal(cost(Counts.backfillStatements(2000)[0]).n,scratch,'idempotent');
db.exec(Counts.backfillStatements(2000)[1]);

// Drift is detected and repaired.
db.exec('DROP TRIGGER person_footer_state_update');
db.exec("UPDATE person_enrichment_state SET status=CASE status WHEN 'due' THEN 'complete' ELSE 'due' END WHERE part<>'person'");
db.exec('UPDATE person_footer_totals SET listed=listed+3');
const dirty=await run('check',{query,page:9,pauseMs:0,log(){}});
assert.ok(dirty.driftedPersons>0);assert.equal(dirty.totalsDrift.listed,3);
await run('repair',{query,page:9,pauseMs:0,log(){}});
assert.deepEqual(stored(),recount(),'repaired');
db.exec(carrier.slice(carrier.indexOf('CREATE TRIGGER person_footer_state_update'),carrier.indexOf('CREATE TRIGGER person_footer_state_delete')));

// Write amplification, rows including the triggers' own: a clock write costs nothing extra, a change that moves no flag costs nothing extra, a flip costs two rows.
addPerson(N+1);indexed(N+1);
for(const source of ['tmdb','wikidata'])db.prepare("INSERT INTO person_enrichment_state (person_id,part,source,status,due_since,updated_at) VALUES (?,'name',?,'due',?,?)").run(pid(N+1),source,at,at);
const where=source=>` WHERE person_id='${pid(N+1)}' AND source='${source}'`;
const written=sql=>{const out=cost(sql);return [out.n-scratch,out.own];};
assert.deepEqual(written("UPDATE person_enrichment_state SET revision=revision+1"+where('tmdb')),[1,1]);
assert.deepEqual(written("UPDATE person_enrichment_state SET status='complete'"+where('tmdb')),[1,1],'the other source is still due');
assert.deepEqual(written("UPDATE person_enrichment_state SET status='complete'"+where('wikidata')),[3,1],'the flip writes the flags row and the totals row; SQL changes(), which the writers assert, counts only its own');

// Every trigger read is by key: no table is scanned.
const view=Counts.backfillStatements(10)[0];
const plan=sqlite('EXPLAIN QUERY PLAN '+view+';').split('\n').map(line=>line.replace(/^[|`\s-]+/,'')).filter(Boolean);
for(const detail of plan){assert.doesNotMatch(detail,/^SCAN (p|o|t|i|s|f|person)\b/,detail);assert.doesNotMatch(detail,/\(kind=\?\)/,'the names of one Person, never of every Person: '+detail);}
assert.ok(plan.some(detail=>/t USING .*\(person_id=\?/.test(detail)));

// What the two judged rows count, state by state.
let id=N+10;
const flags=(states,cohort='new')=>{
 const i=id++;addPerson(i);indexed(i);
 db.prepare("INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,updated_at) VALUES (?,'person','*','active',?,?,?)").run(pid(i),cohort,at,at);
 for(const [source,status,reason=null,retry=null,streak=0] of states)db.prepare("INSERT INTO person_enrichment_state (person_id,part,source,status,reason,retry_at,transport_streak,due_since,updated_at) VALUES (?,'name',?,?,?,?,?,?,?)").run(pid(i),source,status,reason,retry,streak,at,at);
 return rows(`SELECT no_source,deferred FROM person_footer_flags WHERE person_id='${pid(i)}'`)[0];
};
const answered=[['tmdb','complete','no_russian_name'],['wikidata','not_applicable','no_proven_key']];
assert.equal(flags(answered).no_source,1);
assert.equal(flags([['tmdb','not_applicable','no_proven_key'],['wikidata','not_applicable','no_proven_key']]).no_source,0,'nobody was asked');
assert.equal(flags(answered,'history').no_source,0,'the AI step is still to come');
assert.equal(flags([...answered,['ai','complete_with_gaps','model_null']],'history').no_source,1);
assert.equal(flags([['tmdb','due','upstream_cooldown',at]]).deferred,0,'a cooldown wait is not an error');
assert.equal(flags([['tmdb','due','upstream_cooldown',at,1]]).deferred,1,'a thrown attempt after it is');
assert.equal(flags([['tmdb','due','http_500',at]]).deferred,1);

// The view and the triggers make a rebuild of a watched table fail: a later migration must drop them first and recreate them.
assert.throws(()=>db.exec('CREATE TABLE person_search_sort_new (person_id TEXT);DROP TABLE person_search_sort;ALTER TABLE person_search_sort_new RENAME TO person_search_sort'),/person_footer|no such table/);
const watched=['person','person_enrichment_state','person_search_sort','person_search_term','person_portrait_source','person_footer_flags'];
const rebuilds=(sql,table)=>new RegExp(`(DROP TABLE(\\s+IF EXISTS)?\\s+${table}\\b|ALTER TABLE\\s+${table}\\s+RENAME)`,'i').test(sql);
const safe=sql=>watched.every(table=>!rebuilds(sql,table))||(/DROP VIEW\s+(IF EXISTS\s+)?person_footer_flags_now/i.test(sql)&&/CREATE VIEW person_footer_flags_now/i.test(sql)&&/CREATE TRIGGER person_footer_/i.test(sql));
assert.equal(safe('DROP TABLE person;'),false);assert.equal(safe('ALTER TABLE person_search_term RENAME TO t_old;'),false);assert.equal(safe('ALTER TABLE person ADD COLUMN x TEXT;DROP TABLE person_redirect;'),true);
const numbered=fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort(),admitted=numbered.find(n=>n.endsWith('_person_footer_counts.sql'));
for(const name of admitted?numbered.filter(n=>n>admitted):[])assert.ok(safe(fs.readFileSync('migrations/'+name,'utf8')),name+' rebuilds a watched table without dropping and recreating the footer count view and triggers');
console.log('person footer counts ok');
