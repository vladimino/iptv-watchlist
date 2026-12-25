// AIR-1133: the one-off removal of the staging rows of published stages (scripts/published-epg-stage-cleanup.mjs) over the real migration chain in SQLite. Offline only.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import {publishGeneration} from '../src/published-epg.js';
import {renderSql} from '../scripts/d1-adapter.mjs';
import {cleanup,parseArgs} from '../scripts/published-epg-stage-cleanup.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-cleanup-')),file=path.join(root,'db.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
sqlite(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite("UPDATE published_epg_authority SET mode='d1',cutover='open' WHERE id=1;");
const env={DB:d1Standin(file)};
const all=async(sql,params=[])=>(await env.DB.prepare(sql).bind(...params).all()).results;
let buffer=null,batches=0;
const adapter={all,run:async(sql,params)=>{buffer.push(renderSql(sql,params)+';');},
 transaction:async fn=>{buffer=[];await fn();batches++;sqlite('BEGIN;\n'+buffer.join('\n')+'\nCOMMIT;');buffer=null;}};
const count=async sql=>(await all(sql))[0].n;
const rows=()=>count('SELECT COUNT(*) AS n FROM published_epg_stage_row');
const leftover=id=>sqlite("INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,doc_kind,item_ordinal,film_id) VALUES ('"+id+"',0,0,'member','programme',0,'film:a'),('"+id+"',0,1,'member','watchlist',0,'film:a');");

let previous=null;
for(const run of ['run-a','run-b','run-c']){
 await publishGeneration(env,{programmeRunId:run,phase:'published',expectedProgrammeRunId:previous,programme:{runId:run,films:[{id:'film:a',shows:[]}]},watchlist:{films:[]}},{now:0});
 previous=run;leftover(run);
}
// A stage that is still loading keeps its rows and is never part of the cohort.
sqlite("INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('run-open','run-open','published','x','loading','o','n',1,0,1,2,0,0,'t','t');");
leftover('run-open');
const published=await count('SELECT COUNT(*) AS n FROM published_epg_show')+await count('SELECT COUNT(*) AS n FROM published_epg_member');
const kept=async()=>({headers:await count('SELECT COUNT(*) AS n FROM published_epg_stage'),chunks:await count('SELECT COUNT(*) AS n FROM published_epg_stage_chunk'),published:await count('SELECT COUNT(*) AS n FROM published_epg_show')+await count('SELECT COUNT(*) AS n FROM published_epg_member')});
const before=await kept();

const dry=await cleanup(adapter);
assert.deepEqual([dry.stagesWithRows,dry.publishedRows,dry.liveClaims,batches,await rows(),dry.showRowsNotLive],[3,6,0,0,8,0]);
// Staged shows the live run no longer holds are counted as distinct slots over all stages, and the apply needs the acknowledgement.
const staged=(id,ordinal,start)=>"INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,item_ordinal,film_id,channel_id,start_ms) VALUES ('"+id+"',0,"+ordinal+",'show',0,'film:a','ch',"+start+");";
sqlite(staged('run-a',2,5)+staged('run-a',3,5)+staged('run-b',2,5)+staged('run-b',3,7)+staged('run-open',2,9));
assert.equal((await cleanup(adapter)).showRowsNotLive,2);
const lossy={apply:true,expectStages:3,expectRows:10};
await assert.rejects(cleanup(adapter,lossy),/history_loss_not_acknowledged: 2 /);
assert.deepEqual([batches,await rows()],[0,13]);
const acknowledged=await cleanup({...adapter,transaction:async()=>{throw new Error('reached_delete');}},{...lossy,acknowledgeHistoryLoss:true}).catch(error=>error.message);
assert.equal(acknowledged,'reached_delete');
sqlite("DELETE FROM published_epg_stage_row WHERE kind='show';");
const go={apply:true,expectStages:3,expectRows:6};
await assert.rejects(cleanup(adapter,{...go,expectRows:5}),/pins_moved/);
assert.equal(batches,0);

// A live claim stops the run before any batch; a claim taken between the check and the batch aborts the batch itself.
sqlite("UPDATE published_epg_stage SET claim_expires_at=9999999999999 WHERE programme_run_id='run-open';");
const blocked=await cleanup(adapter,go);
assert.deepEqual([blocked.stopped,blocked.stagesCleaned,batches,await rows()],['live_claim',0,0,8]);
sqlite("UPDATE published_epg_stage SET claim_expires_at=0 WHERE programme_run_id='run-open';");
const racing={...adapter,transaction:async fn=>{sqlite("UPDATE published_epg_stage SET claim_expires_at=9999999999999 WHERE programme_run_id='run-open';");return adapter.transaction(fn);}};
await assert.rejects(cleanup(racing,go),/CHECK constraint failed/);
assert.equal(await rows(),8);
sqlite("UPDATE published_epg_stage SET claim_expires_at=0 WHERE programme_run_id='run-open';");

// Bounded, resumable with new pins.
const first=await cleanup(adapter,{...go,maxStages:1});
assert.deepEqual([first.stagesCleaned,first.rowsRemoved,first.stopped,first.after.publishedRows],[1,2,'max_stages',4]);
const rest=await cleanup(adapter,{apply:true,expectStages:2,expectRows:4});
assert.deepEqual([rest.stagesCleaned,rest.stopped,rest.after.stagesWithRows,rest.after.publishedRows],[2,null,0,0]);
assert.equal(await rows(),2,'only the loading stage keeps its rows');
assert.deepEqual(await kept(),before);
assert.equal(before.published,published);
assert.equal((await cleanup(adapter)).publishedRows,0);

assert.deepEqual(parseArgs([]),{apply:false});
assert.equal(parseArgs(['--apply','--confirm-go','--expect-stages','1','--expect-rows','1','--acknowledge-history-loss']).acknowledgeHistoryLoss,true);
assert.throws(()=>parseArgs(['--acknowledge-history-loss']),/usage/);
assert.deepEqual(parseArgs(['--apply','--confirm-go','--expect-stages','3','--expect-rows','6']),{apply:true,expectStages:3,expectRows:6});
for(const argv of [['--apply'],['--apply','--confirm-go'],['--confirm-go'],['--apply','--expect-stages','1','--expect-rows','1'],['--max-stages','1'],['--x']])assert.throws(()=>parseArgs(argv),/usage/);
fs.rmSync(root,{recursive:true,force:true});
console.log('published EPG stage cleanup: dry run, pins, live claim, bounded resume and retention of headers passed');
