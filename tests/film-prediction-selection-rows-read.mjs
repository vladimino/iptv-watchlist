// AIR-891: rows_read of the film_id selection statements on the real migration chain at production shape (scripts/air-891-selection-scale.mjs at 0.1 scale: 1,690 Films), with D1's own meter (workerd).
// The caps are a boundedness guard with headroom over the measured values, not a latency gate. Before the fix the same catalog could not run the real content policy at all (SQLITE_NOMEM) and,
// with a stub policy, read about 226,000 rows for one page and 223,000 to inspect one Film.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'..'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'air891-')),out=path.join(dir,'out.json');
try{
 execFileSync(process.execPath,[path.join(root,'scripts/air-891-selection-scale.mjs')],{env:{...process.env,AIR891_SCALE:'0.1',AIR891_OUT:out},stdio:['ignore','ignore','inherit']});
 const {table,statements}=JSON.parse(fs.readFileSync(out,'utf8'));
 assert.deepEqual(statements.flatMap(step=>step.measured.filter(m=>m.error).map(()=>step.name)),[],'every statement runs');
 const rows=Object.fromEntries(table.map(step=>[step.name,step]));
 for(const [name,cap] of [
  ['recovery facts',10_000],
  ['select 100',70_000],
  ['one page of 100 (all categories)',110_000],
  ['diagnostics',140_000],
  ['inspect one Film',200],
  ['select 100, Hot and Watchlist held (Cold)',220_000],
 ])assert.ok(rows[name].rows_read>0&&rows[name].rows_read<=cap,`${name}: ${rows[name].rows_read} rows read, cap ${cap}`);
 assert.equal(rows['select 100'].note.trim(),'filled 100');
 assert.equal(rows['select 100, Hot and Watchlist held (Cold)'].note.trim(),'filled 100');
 console.log('film prediction selection rows read: ok');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
