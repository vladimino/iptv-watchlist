import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-796: test support. A scratch database with the real migrations whose Events authority marker has made its one transition (r2 -> d1), the state in which the D1 Event
// publisher and reader of migration 0059 are allowed to run. Offline scratch sqlite only: nothing here touches a production database.
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
export const SWITCH_SQL="UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-05T20:00:00.000Z' WHERE id=1;";
export function switchEventsToD1(file){
 const result=sqliteSync(['-bail',file],{input:SWITCH_SQL,encoding:'utf8',maxBuffer:1<<24});
 if(result.status!==0)throw new Error(result.stderr||'events switch failed');
 return file;
}
export const migratedD1=(upTo=Infinity)=>switchEventsToD1(migrated(upTo));
