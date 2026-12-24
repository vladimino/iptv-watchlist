// AIR-1076: mutation check of the archive import engine. Each mutant is the built bundle with ONE rule of src/domain/letterboxd-archive-import.js removed;
// tests/letterboxd-archive-import.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 ['a damaged ratings.csv is planned as if intact',"if (tables.ratings.invalidRows.length) return refused","if (false) return refused"],
 ['a contradicted rating row is accepted',"previous.rating !== row.rating)) return refused","false)) return refused"],
 ['a header-only ratings.csv is accepted',"if (!tables.ratings.rows.length && ratingsStored !== false)","if (false)"],
 ['an older archive is accepted',"Date.parse(generatedAt) < last","false"],
 ['a removal ignores the age of the stored rating'," && Date.parse(effective.observedAt) < Date.parse(generatedAt)",""],
 ['an empty rating is written without a stored one',"if (value === null && !(","if (false && !("],
 ['an equal value adds history',"effective && effective.value === value","false"],
 ['stored viewings are not subtracted',"const added = rows.length - known;","const added = rows.length;"],
 ['a repeated diary entry counts twice',"else if (!entries.has(row.uri)) {","else {"],
 ['an ambiguous title takes the first code',"else if (codes.size > 1)","else if (false)"],
];
const original=fs.readFileSync('src/domain/letterboxd-archive-import.js','utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in the engine');
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/letterboxd-archive-import.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({LETTERBOXD_ARCHIVE_IMPORT_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('letterboxd-archive-import-mutation: ok ('+MUTANTS.length+' mutants killed)');
