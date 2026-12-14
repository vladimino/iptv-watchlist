// AIR-934 operation B: the offline guard. No production read.
import assert from 'node:assert/strict';
import {createBudget,createReadOnlyTraversalDb,recordProviderMeta,assertWithinCaps,SAMPLE_RANGE_SQL,SAMPLE_COUNT_SQL,assertSampleSqlBounded,classifyServingSample,R2HarnessError} from '../scripts/film-search-r2-harness.mjs';

assert.equal(/\bGROUP\s+BY\b/i.test(SAMPLE_RANGE_SQL+SAMPLE_COUNT_SQL),false);
assertSampleSqlBounded(SAMPLE_RANGE_SQL);
assertSampleSqlBounded(SAMPLE_COUNT_SQL);
const distinct=classifyServingSample([
 {kind:'name',term:'alpha',count:2},{kind:'name',term:'alpha',count:2},
 {kind:'gram',term:'alp',count:3},{kind:'gram',term:'zzz',count:501},
 {kind:'token',term:'ab',count:4},
]);
assert.deepEqual(distinct.incomplete,[]);
assert.equal(distinct.classes.alphabetical_text.q,distinct.classes.prefix_name.q);
assert.equal(distinct.classes.substring_dense.q,'zzz');
const missing=classifyServingSample([{kind:'name',term:'alpha',count:2}]);
assert.ok(missing.incomplete.includes('substring_dense'));
assert.ok(missing.incomplete.includes('short_tokens'));

const budget=createBudget({...{pagesPerQuery:5,pagesTotal:5,rowsReadProviderTotal:10,msWallTotal:60_000,exportRowsReadTotal:1,exportMsTotal:1,exportPageRows:1,loadBatchStatements:1,loadBatchBytes:1,loadRowsWrittenTotal:1},sendsTotal:1,msPerCall:5_000});
const db=createReadOnlyTraversalDb({budget,async sendQuery(){return {results:[{term:'a'}],meta:{rows_read:1,rows_written:0,duration:1}};}});
await db.prepare('SELECT DISTINCT term FROM film_search_term WHERE kind=? AND term>=? AND term<? ORDER BY term LIMIT 8').bind('name','a','b').all();
await assert.rejects(()=>db.prepare('SELECT 1').all(),err=>err.code==='cap_sends');

const over=createBudget({pagesPerQuery:5,pagesTotal:5,rowsReadProviderTotal:10,msWallTotal:60_000,exportRowsReadTotal:1,exportMsTotal:1,exportPageRows:1,loadBatchStatements:1,loadBatchBytes:1,loadRowsWrittenTotal:1});
assert.throws(()=>recordProviderMeta(over,{rows_read:11,rows_written:0,duration:1}),err=>err instanceof R2HarnessError&&err.code==='cap_provider_rows_exceeded');
assert.throws(()=>assertWithinCaps(over),err=>err.code==='cap_provider_rows_exceeded');

const slow=createBudget({pagesPerQuery:5,pagesTotal:5,rowsReadProviderTotal:100,msWallTotal:60_000,exportRowsReadTotal:1,exportMsTotal:1,exportPageRows:1,loadBatchStatements:1,loadBatchBytes:1,loadRowsWrittenTotal:1,msPerCall:1});
const slowDb=createReadOnlyTraversalDb({budget:slow,async sendQuery(){await new Promise(resolve=>setTimeout(resolve,20));return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};}});
await assert.rejects(()=>slowDb.prepare('SELECT 1').all(),err=>err.code==='cap_call');
console.log('film-search-serving-guard: ok');
