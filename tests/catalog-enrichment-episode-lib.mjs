// Test helper: the staged (unnumbered) episode schema applied on top of a migrated scratch database (AIR-737). The file is NOT in the active chain.
import fs from 'node:fs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
export const EPISODE_SQL=fs.readFileSync('migrations/staged/catalog-enrichment-episode.sql','utf8');
export function withEpisode(file){
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+EPISODE_SQL,encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'staged episode schema failed');
 return file;
}
// The staged episode file guards on a complete v67; the active chain also holds 0068 (AIR-862), so the base stops at 67 until the candidate is renumbered.
export const migratedEpisode=()=>withEpisode(migrated(67));
export const migratedEpisodeD1=()=>switchEventsToD1(migratedEpisode());
