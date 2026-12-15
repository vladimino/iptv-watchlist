// ADR 0258: inferred baseline planning and the remote validate/commit steps are retired.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const cli=args=>spawnSync(process.execPath,['scripts/letterboxd-baseline-import.mjs',...args],{encoding:'utf8'});
for(const args of [['validate'],['commit'],['plan','--include-inferred'],['plan','--tmdb-results','/tmp/none.json']]){
 const run=cli(args);
 assert.equal(run.status,2,args.join(' ')+' '+run.stderr);
 assert.match(run.stderr,/retired/);
}
console.log('Letterboxd inferred baseline: validate, commit, --include-inferred and --tmdb-results are retired');
