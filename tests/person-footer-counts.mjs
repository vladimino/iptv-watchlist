// AIR-1184 (ADR 0309). The trigger-maintained Person counts over the real migrated D1 schema plus the staged carrier: after random writes of every watched table the
// stored flags and totals equal a full recount; the backfill is resumable and idempotent; drift is detected and repaired; no number is answered before the schema and
// the backfill; the rows the triggers write are bounded; no later migration may drop a watched table without recreating its triggers.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrated} from './prediction-d1-flow-lib.mjs';
import * as Counts from '../src/person-footer-counts.js';
import {run} from '../scripts/person-footer-counts.mjs';

const carrier=fs.readFileSync('migrations/staged/person-footer-counts.sql','utf8');
const file=migrated(),copy=file.replace(/\.sqlite$/,'-footer-counts.sqlite');fs.copyFileSync(file,copy);
const db=new DatabaseSync(copy);
const at='2026-12-26T00:00:00.000Z',pid=i=>`person:tmdb_actor/${i}`,N=40;
// The writers' authority and membership fences are not the subject here: they are dropped so that any row can be written directly.
db.exec('PRAGMA foreign_keys=OFF');
for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='person_portrait_source'").all())db.exec(`DROP TRIGGER ${name}`);
const env={DB:{prepare:sql=>({first:async()=>db.prepare(sql).get()??null})}};
const all=sql=>db.prepare(sql).all().map(row=>({...row}));
const query=async sql=>{const parts=sql.split(';').filter(Boolean);for(const part of parts.slice(0,-1))db.exec(part);return all(parts.at(-1));};
const addPerson=i=>db.prepare('INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,1,?)').run(pid(i),`tmdb_actor/${i}`,at);

assert.equal(await Counts.readPersonFooterCounts(env),null,'before the schema there is no number');

let seed=7;const rnd=n=>{seed=(seed*48271)%2147483647;return seed%n;},pick=list=>list[rnd(list.length)];
const PARTS=['name','portrait'],SOURCES=['tmdb','wikidata','ai'],STATUSES=['due','complete','complete_with_gaps','not_applicable','needs_attention','deferred_repair'];
const operations=[
 i=>db.prepare('INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,due_since,updated_at) VALUES (?,?,?,?,?,?)').run(pid(i),pick(PARTS),pick(SOURCES),pick(STATUSES),at,at),
 i=>db.prepare('UPDATE person_enrichment_state SET status=?,retry_at=?,revision=revision+1 WHERE person_id=? AND part=? AND source=?').run(pick(STATUSES),rnd(3)?null:at,pid(i),pick(PARTS),pick(SOURCES)),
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
const churn=count=>{for(let k=0;k<count;k++)pick(operations)(rnd(N));};
const recount=()=>all(`SELECT ${Counts.COLUMNS.map(c=>`COALESCE(SUM(${c}),0) AS ${c}`).join(',')} FROM person_footer_flags_now`)[0];
const stored=()=>all(`SELECT ${Counts.COLUMNS.join(',')} FROM person_footer_totals`)[0];

// Data that exists before the apply, then writes while the backfill is between pages.
for(let i=0;i<N;i++){addPerson(i);if(rnd(10))operations[4](i);}
churn(600);
db.exec(carrier);
assert.equal(await Counts.readPersonFooterCounts(env),null,'before the backfill there is no number');
churn(100);
await run('backfill',{query,page:7,pauseMs:0,maxPages:2,log(){}});
assert.equal(await Counts.readPersonFooterCounts(env),null,'a partial backfill shows no number');
churn(200);
addPerson(N);operations[4](N);
await run('backfill',{query,page:7,pauseMs:0,log(){}});
assert.deepEqual(stored(),recount(),'totals equal a full recount after the backfill');
assert.ok((await Counts.readPersonFooterCounts(env)).total>0);

// Every operation, checked against a recount as it goes.
for(let round=0;round<300;round++){churn(10);assert.deepEqual(stored(),recount(),'round '+round);}
for(const column of Counts.COLUMNS)assert.ok(recount()[column]>=0);
const clean=await run('check',{query,page:9,pauseMs:0,log(){}});
assert.equal(clean.driftedPersons,0);assert.ok(Object.values(clean.totalsDrift).every(v=>v===0));

// A repeated page writes nothing.
const changes=()=>all('SELECT total_changes() AS n')[0].n;
db.exec("UPDATE person_footer_totals SET cursor=''");
let before=changes();db.exec(Counts.backfillStatements(2000)[0]);assert.equal(changes(),before,'idempotent');
db.exec(Counts.backfillStatements(2000)[1]);

// Drift is detected and repaired.
db.exec('DROP TRIGGER person_footer_state_update');
db.exec("UPDATE person_enrichment_state SET status=CASE status WHEN 'due' THEN 'complete' ELSE 'due' END");
db.exec('UPDATE person_footer_totals SET listed=listed+3');
const dirty=await run('check',{query,page:9,pauseMs:0,log(){}});
assert.ok(dirty.driftedPersons>0);assert.equal(dirty.totalsDrift.listed,3);
await run('repair',{query,page:9,pauseMs:0,log(){}});
assert.deepEqual(stored(),recount(),'repaired');
db.exec(carrier.slice(carrier.indexOf('CREATE TRIGGER person_footer_state_update'),carrier.indexOf('CREATE TRIGGER person_footer_state_delete')));

// Write amplification, rows including the triggers' own: a clock write costs nothing extra, a change that moves no flag costs nothing extra, a flip costs two rows.
addPerson(N+1);operations[4](N+1);
for(const source of ['tmdb','wikidata'])db.prepare("INSERT INTO person_enrichment_state (person_id,part,source,status,due_since,updated_at) VALUES (?,'name',?,'due',?,?)").run(pid(N+1),source,at,at);
const cost=sql=>{const b=changes();db.exec(sql);return changes()-b;};
const where=source=>` WHERE person_id='${pid(N+1)}' AND source='${source}'`;
assert.equal(cost("UPDATE person_enrichment_state SET revision=revision+1"+where('tmdb')),1);
assert.equal(cost("UPDATE person_enrichment_state SET status='complete'"+where('tmdb')),1,'the other source is still due');
assert.equal(db.prepare('SELECT changes() AS n').get().n,1,'SQL changes(), which the writers assert, does not count trigger rows');
assert.equal(cost("UPDATE person_enrichment_state SET status='complete'"+where('wikidata')),3,'the flip writes the flags row and the totals row');

// Every trigger read is by key: no table is scanned.
const view=Counts.backfillStatements(10)[0];
const plan=all('EXPLAIN QUERY PLAN '+view).map(row=>row.detail);
for(const detail of plan){assert.doesNotMatch(detail,/^SCAN (p|o|t|i|s|f|person)\b/,detail);assert.doesNotMatch(detail,/\(kind=\?\)/,'the names of one Person, never of every Person: '+detail);}
assert.ok(plan.some(detail=>/t USING .*\(person_id=\?/.test(detail)));

// A later migration that drops or renames a watched table must recreate its triggers.
const watched=['person_enrichment_state','person_search_sort','person_search_term','person_portrait_source','person_footer_flags'];
for(const name of fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)&&Number(n.slice(0,4))>111)){
 const sql=fs.readFileSync('migrations/'+name,'utf8');
 for(const table of watched)if(new RegExp(`(DROP TABLE|ALTER TABLE)\\s+(IF EXISTS\\s+)?${table}\\b`,'i').test(sql))assert.match(sql,/CREATE TRIGGER person_footer_/,name+' rebuilds '+table+' without the footer count triggers');
}
db.close();
console.log('person footer counts ok');
