import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Shared test database pieces for the canonical writer tests: one migration-chain template database, copied per scenario, and the D1 stand-in environment factory. Nothing here touches R2, Cloudflare or production.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

export const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-canonical-test-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;";
let preparedTemplate=null;
// The one template: the whole migration chain, baseline verified, marker `prepared`. Built once per process; every scenario database is a copy of it.
export function template(){
 if(preparedTemplate)return preparedTemplate;
 const file=path.join(root,'template-prepared.sqlite');
 sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sqlite(file,VERIFY);
 return preparedTemplate=file;
}
let n=0;
export const copyOf=(source,label)=>{const file=path.join(root,label+'-'+(n++)+'.sqlite');fs.copyFileSync(source,file);return file;};
export const fresh=()=>copyOf(template(),'p');
// The same database moved to `open` (what the handoff batch leaves): mode d1, generation 2. The rows stay exactly as they are.
export const opened=file=>{const out=copyOf(file,'c');sqlite(out,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");return out;};
export const envOf=file=>({DB:d1Standin(file)});
