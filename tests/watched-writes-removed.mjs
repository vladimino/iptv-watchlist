// AIR-1224 follow-up: the archive import is the only owner of watched marks and ratings. The site's manual write routes are gone and
// the Finds card offers no «Смотрел».
import fs from 'node:fs';
import assert from 'node:assert/strict';
const read=file=>fs.readFileSync(new URL('../'+file,import.meta.url),'utf8');
for(const file of ['src/worker.js','src/enrichment.js','src/letterboxd-facts.js','public/app.js','public/index.html','public/styles.css']){
 assert.doesNotMatch(read(file),/catalog\/watched|actual-ratings|recordOwnerWatchedMark|watchedMarkEnabled|finds-watched|finds-notice|>Смотрел</,file);
}
console.log('manual watched and rating writes stay removed');
