// AIR-720 E1.2: the Events write-admission carrier is part of the numbered chain from the provisional 0082 on, so a test that wants it installed on a full chain must not apply it twice
// (the second INSERT is refused by the one-row trigger even as INSERT OR IGNORE). On a chain below 0082 it installs the staged carrier byte for byte, as before.
import fs from 'node:fs';
import {sqliteSync} from '../sqlite-session.mjs';
export const STAGED_CARRIER=fs.readFileSync(new URL('../../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
export function installCarrier(file){
 const probe=sqliteSync(['-json','-bail',file],{input:"SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'event_write_admission';",encoding:'utf8'});
 if(probe.status!==0)return probe;
 if(JSON.parse(probe.stdout)[0].n>0)return {status:0,stderr:'',stdout:'already installed'};
 return sqliteSync(['-bail',file],{input:STAGED_CARRIER,encoding:'utf8',maxBuffer:1<<24});
}
