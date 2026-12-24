import {scratchDir} from './scratch-dir.mjs';
// AIR-770: the on-hold migrations (migrations/on-hold) are not part of the active chain (which ends at 0057). Their dormant-feature tests still prove the frozen
// SQL, so they build the historical chain explicitly: the active files up to 0057, then every on-hold file in its original number (0058 to 0061).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
// The historical chain is the frozen prefix up to 0057; an active migration after it (the Canonical Person 0058) is not part of it, as its number is also the original number of a held file.
const active=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=57).sort();
const hold=fs.readdirSync('migrations/on-hold').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const holdNames=()=>[...active,...hold].sort();
export const holdRead=name=>fs.readFileSync((hold.includes(name)?'migrations/on-hold/':'migrations/')+name,'utf8');
const root=scratchDir('iptv-hold-chain-');
let databases=0;
// A scratch database at the historical chain up to and including version `upTo` (active files plus the held files in their original numbers).
export function holdMigrated(upTo=Infinity){
 const file=path.join(root,'hold-'+(databases++)+'.sqlite');
 const names=holdNames().filter(name=>Number(name.slice(0,4))<=upTo);
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.map(holdRead).join('\n'),encoding:'utf8',maxBuffer:1<<28});
 if(result.status!==0)throw new Error(result.stderr||'hold chain failed');
 return file;
}
