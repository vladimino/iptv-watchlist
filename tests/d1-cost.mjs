import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
// The `d1_cost` line (src/d1-cost.js): what a user read and an enrichment slice cost D1, with no SQL text, literal or id; written on a throw too; the D1 error class on the overload lines.
import assert from 'node:assert/strict';
import {d1ErrorClass,statementFamily,withD1Cost} from '../src/d1-cost.js';
import {createPacer} from '../src/d1-pacing.js';
import {countingEnv,drain} from '../src/catalog-enrichment-drain.js';
import {drainPerson} from '../src/person-enrichment-executor.js';

const lines=[],warned=[];const log=console.log,warn=console.warn;
console.log=text=>lines.push(text);console.warn=text=>warned.push(text);
const parsed=()=>lines.splice(0).map(line=>JSON.parse(line)).filter(line=>line.event==='d1_cost');

// ---- labels ----
for(const [sql,family] of [
 ['SELECT * FROM film_external_id WHERE value=?','select:film_external_id'],
 ["SELECT 'from secret_1' AS x FROM film",'select:film'],
 ['SELECT j.value FROM json_each(?) j JOIN film f ON f.id=j.value','select:film'],
 ['INSERT OR IGNORE INTO person (id) SELECT id FROM staged','insert:person'],
 ['WITH c AS (SELECT 1) UPDATE film SET a=replace(a,?,?) WHERE id=?','update:film'],
 ["SELECT replace(title,'a','b') FROM film",'select:film'],
 ['DELETE FROM published_epg_show','delete:published_epg_show'],
 ['SELECT 1','other'],[undefined,'other'],
])assert.equal(statementFamily(sql),family,String(sql));

for(const [message,klass] of [
 ['D1_ERROR: D1 DB is overloaded. Requests queued for too long.','queued_too_long'],
 ['D1_ERROR: D1 DB is overloaded. Too many requests queued.','queued_too_long'],
 ['D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.','window_limit'],
 ['D1_ERROR: D1 DB exceeded its CPU time limit and was reset.','reset'],
 ['D1_ERROR: UNIQUE constraint failed: film.id','other'],
 ['D1_ERROR: no such table: film: SQLITE_ERROR',null],
])assert.equal(d1ErrorClass(new Error(message)),klass,message);
assert.equal(d1ErrorClass(new Error('wrapped',{cause:new Error('Requests queued for too long')})),'queued_too_long');

// ---- the counting binding ----
const meta=(read,written,duration)=>({meta:{rows_read:read,rows_written:written,duration}});
const statement=sql=>({sql,bind(){return statement(sql);},all:async()=>({results:[],...meta(10,0,1.5)}),run:async()=>meta(1,2,2),first:async()=>null});
const batched=[];
const fake={prepare:statement,batch:async list=>{batched.push(...list);return list.map(()=>meta(100,0,3));}};
{
 const {env,counter}=countingEnv({DB:fake});
 await env.DB.prepare('SELECT * FROM film WHERE id=?').bind('film:secret').all();
 await env.DB.prepare('SELECT * FROM film').first();
 await env.DB.batch([env.DB.prepare('SELECT * FROM person WHERE id=?').bind('p1'),env.DB.prepare('SELECT * FROM person').bind()]);
 assert.ok(batched.every(item=>Object.getPrototypeOf(item)===Object.prototype&&item.sql),'a batch is sent the statements of the binding');
 assert.equal(env.DB[Symbol.for('iptv.d1.binding')],fake);
 assert.equal(await withD1Cost({scope:'request',path:'/api/programme'},counter,async()=>7),7);
 const [line]=parsed();
 assert.ok(!Number.isNaN(Date.parse(line.startedAt)));delete line.startedAt;
 assert.deepEqual(line,{event:'d1_cost',scope:'request',path:'/api/programme',calls:3,durationMs:8,rowsRead:210,rowsWritten:0,top:'select:person',topRows:200,noMeta:1});
}

// ---- written on a throw too, with the class; the pacing line names it ----
const refuse=async()=>{throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');};
const refusing={prepare:()=>({bind(){return this;},first:refuse,all:refuse,run:refuse}),batch:refuse};
{
 const {env,counter}=countingEnv({DB:refusing});
 await assert.rejects(withD1Cost({scope:'request',path:'/api/programme'},counter,()=>env.DB.prepare('SELECT secret').bind('id').all()),/queued/);
 const [line]=parsed();
 assert.deepEqual([line.threw,line.failed,line.d1Error,line.top],[true,1,'queued_too_long',null]);
 assert.ok(!JSON.stringify(line).includes('secret'));
 createPacer({lane:'film',counter,sleep:async()=>{}}).observe();
 assert.equal(JSON.parse(warned.at(-1)).d1Error,'queued_too_long');
}

// ---- one line per Film and Person slice, also when the slice throws ----
for(const [scope,run] of [['film_slice',()=>drain({DB:refusing},{runId:'r'})],['person_slice',()=>drainPerson({DB:refusing},{runId:'r'})]]){
 lines.length=0;
 await run().catch(()=>{});
 const found=parsed();
 assert.equal(found.length,1,scope);
 assert.deepEqual([found[0].scope,found[0].d1Error],[scope,'queued_too_long'],scope);
}
// ---- the Worker: one line per user read of the page, and the class on its refusal line ----
{
 const worker=(await import(pathToFileURL(workerBundle().index).href)).default;
 const env={DB:refusing,BUCKET:{get:async()=>null,head:async()=>null,list:async()=>({objects:[]})}};
 for(const path of ['/api/programme','/api/catalog/available','/api/enrichment/view','/api/enrichment/footer/status']){
  lines.length=0;
  const response=await worker.fetch(new Request('https://iptv.example'+path),env,{waitUntil(){}}).catch(()=>null);
  const all=lines.map(line=>JSON.parse(line)),cost=all.filter(line=>line.event==='d1_cost');
  assert.equal(cost.length,1,path);
  assert.deepEqual([cost[0].scope,cost[0].path],['request',path]);
  assert.ok(cost[0].calls>0,path);
  for(const refusal of all.filter(line=>line.event==='user_read_refused'))assert.equal(refusal.d1Error,'queued_too_long',path);
  process.stdout.write(path+' '+response?.status+' '+all.map(line=>line.event+':'+(line.d1Error||'')).join(',')+'\n');
 }
}
console.log=log;console.warn=warn;
console.log('d1-cost: ok');
