#!/usr/bin/env node
// AIR-1184 operator (docs/runbooks/person-footer-counts-apply.md): backfill, drift check and repair of the footer Person counts on D1 through wrangler.
//   node scripts/person-footer-counts.mjs status|check            read only
//   node scripts/person-footer-counts.mjs backfill|repair --confirm-go    writes; each needs its own owner GO
// Options: --local (default is --remote), --page=N (1..2000), --pause-ms=N, --max-pages=N. One failed or unreadable call stops the run; run it again to resume.
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import * as Counts from '../src/person-footer-counts.js';

export async function run(mode,{query,page=Counts.BACKFILL_PAGE,pauseMs=1000,maxPages=Infinity,log=console.log}){
 const sleep=()=>new Promise(resolve=>setTimeout(resolve,pauseMs));
 const one=async sql=>{const rows=await query(sql);const row=rows?.[0];if(!row)throw new Error('empty_answer');return row;};
 if(mode==='status'){const row=await one(Counts.PROGRESS_SQL);log(JSON.stringify(row));return row;}
 if(mode==='check'){
  const totals=await one(Counts.TOTALS_DRIFT_SQL);
  let after='',drifted=0,pages=0;
  while(pages<maxPages){const row=await one(Counts.pageDriftStatement(after,page));if(row.last===null)break;drifted+=row.drifted;after=row.last;pages++;await sleep();}
  const report={totalsDrift:totals,driftedPersons:drifted,pages};log(JSON.stringify(report));return report;
 }
 if(mode!=='backfill'&&mode!=='repair')throw new Error('unknown mode '+mode);
 if(mode==='repair')await query(Counts.REPAIR_RESET_SQL);
 let pages=0,row=await one(Counts.PROGRESS_SQL);
 while(row.more&&pages<maxPages){
  await query(Counts.backfillStatements(page).join(';'));
  pages++;
  row=await one(Counts.PROGRESS_SQL);
  log(JSON.stringify({pages,...row}));
  if(row.more)await sleep();
 }
 // a database with no Person at all still becomes ready
 if(!row.more&&!row.ready){await query(Counts.backfillStatements(page).join(';'));row=await one(Counts.PROGRESS_SQL);}
 if(mode==='repair'&&!row.more){await query(Counts.REPAIR_TOTALS_SQL);row=await one(Counts.PROGRESS_SQL);}
 return row;
}

function wrangler(target){
 return async sql=>{
  const out=JSON.parse(execFileSync('npx',['wrangler','d1','execute','iptv',target,'--json','--command',sql],{encoding:'utf8',maxBuffer:1<<26}));
  if(!Array.isArray(out)||!out.every(item=>item.success))throw new Error('d1_failed');
  return out[out.length-1].results;
 };
}

if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
 const [mode,...flags]=process.argv.slice(2),option=name=>flags.find(flag=>flag.startsWith(`--${name}=`))?.split('=')[1];
 if((mode==='backfill'||mode==='repair')&&!flags.includes('--confirm-go')){console.error(`${mode} writes to D1: it needs an owner GO and --confirm-go`);process.exit(2);}
 await run(mode,{query:wrangler(flags.includes('--local')?'--local':'--remote'),
  ...(option('page')?{page:Number(option('page'))}:{}),...(option('pause-ms')?{pauseMs:Number(option('pause-ms'))}:{}),...(option('max-pages')?{maxPages:Number(option('max-pages'))}:{})});
}
