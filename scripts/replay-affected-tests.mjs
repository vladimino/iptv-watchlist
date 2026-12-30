// AIR-1309. Would scripts/test-impact.mjs have picked the nightly test that a merge broke? Run by hand in a clone with history: node scripts/replay-affected-tests.mjs
// Each row is a merge of main whose failure was reproduced by running the test on that commit (docs/evidence/ci/air-1309-affected-nightly-tests-2026-12-30.md).
// CI does not run it: its checkouts are shallow. Exits 1 when a test would have been missed, 2 when a commit is not in this clone.
import {execFileSync} from 'node:child_process';
import {selectBetween} from './test-impact.mjs';

const CASES=[
 ['f18aa9fef','#2446','watchlist-routes.mjs'],
 ['05bc68564','#2454','watchlist-routes.mjs'],
 ['7ec00673b','#2474','watchlist-routes.mjs'],
 ['1a5a8364f','#2554','prediction-p17e-profile.mjs'],
 ['96b95313e','#2037','watchlist-routes.mjs'],
 ['0d24f2923','#2167','footer-memory.mjs'],
 ['9ea013b8a','#2196','letterboxd-diary-identity-mutation.mjs'],
 ['952ffda85','#1857','admin-live-reader-mutation.mjs'],
 ['6020c0760','#1871','canonical-receipted-writers-mutation.mjs'],
];
let missed=0,absent=0;
for(const [commit,pull,test] of CASES){
 try{execFileSync('git',['cat-file','-e',commit+'^1^{tree}'],{stdio:'ignore'});}catch{absent++;console.log(`absent    ${commit} ${pull} ${test}`);continue;}
 const {selected,tests,fallback}=await selectBetween(process.cwd(),commit+'^1',commit,'non-functional'),reason=selected.get(test);
 if(!reason)missed++;
 // The reason comes from the graph; a fallback is only shown beside it and does not count as a catch.
 console.log(`${reason?'selected ':'MISSED   '} ${commit} ${pull} ${test} (${selected.size} of ${tests.length}${fallback.length?', also fallback':''}): ${reason??'-'}`);
}
process.exitCode=missed?1:absent?2:0;
