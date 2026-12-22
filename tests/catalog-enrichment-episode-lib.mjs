import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Test helper: the staged episode DDL (AIR-737 slice (b) / AIR-738). The numbered admission is 0088; this carrier writes no schema_contract row.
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
// The staged carrier is DDL-only. Workflow fixtures still apply it on a complete v67; numbered 0088 guards v87.
export const migratedEpisode=()=>withEpisode(migrated(67));
export const migratedEpisodeD1=()=>switchEventsToD1(migratedEpisode());
