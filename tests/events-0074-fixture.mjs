import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720: the populated v73 predecessor shared by the 0074 package tests. Production at the apply is a complete v73 whose Events authority is still r2 at generation 0 and which already holds
// imported Events. The fixture publishes representative Events (children, sources, the registered legacy key) through the REAL shared publisher on a donor chain, then copies those exact rows
// into a fresh r2/0 chain through 0073, so a test compares exact rows (not counts) across the single apply. Offline scratch sqlite only.
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';

export const EVENT_TABLES=['event_record','event_ref','event_source','event_legacy_key','event_assert'];
const run=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
export const EVENTS=[
 {id:'slot-2026-12-05T1800-watchlist',type:'watchlist',occurredAt:'2026-12-05T10:00:00.000Z',details:{outcome:'ok',added:2,removed:1},
  refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'abc',title:'Один',year:2001,tmdb:'11'},{role:'added',ord:1,sourceKind:'letterboxd',sourceRef:'def',title:'Два',year:2002},{role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'ghi',title:'Три',year:2003}],
  sources:[{kind:'run',ref:'epg-run-9'}]},
 {id:'epg-2026-12-06',type:'epg',occurredAt:'2026-12-06T09:30:00.000Z',details:{films:3},refs:[],sources:[{kind:'run',ref:'epg-run-10'},{kind:'import',ref:'legacy-77'}]},
];
// A complete v73 chain whose Events authority is the production pre-C2 state (r2, generation 0) and which holds the representative Events above.
export async function populatedV73(events=EVENTS){
 const donor=migratedD1(73);
 const env={DB:d1Standin(donor)};
 for(const event of events)await Store.publishEvent(env,event);
 const file=migrated(73);
 run(file,"ATTACH '"+donor+"' AS donor;\n"+EVENT_TABLES.filter(name=>name!=='event_assert').map(name=>'INSERT INTO '+name+' SELECT * FROM donor.'+name+';').join('\n')+'\nDETACH donor;\n');
 return file;
}
export const rowsOf=file=>Object.fromEntries(EVENT_TABLES.map(name=>[name,sql(file,'SELECT * FROM '+name).map(row=>JSON.stringify(row)).sort().map(text=>JSON.parse(text))]));
