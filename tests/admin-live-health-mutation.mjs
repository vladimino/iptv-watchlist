// AIR-1028: mutation check of live programme Health. Each mutant is the built bundle with ONE rule of src/admin/health.js removed or inverted; tests/admin-live-health.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 // The anchor holds the Health coverage too: Limbo declares the same age in the same bundle (AIR-1030).
 ['the composer declares the metadata age unevaluated',"coverage:{films:'complete'},metadataAge:'unevaluated',","coverage:{films:'complete'},"],
 ['metadataState makes no freshness judgement',"present:!!stored,ageUnevaluated:true,","present:!!stored,"],
 ['canonical credits stand for the missing format stamp',"stored?.peopleVersion??(stored?.creditsPresent?1:null)","stored?.peopleVersion"],
 ['a row without a synopsis is partial',"synopsisPresent:stored?.synopsisPresent===true","synopsisPresent:true"],
 ['a needs_attention state is a failed metadata dimension',"failure:record.metadata.failed?'needs_attention':null","failure:null"],
 ['a member without a Film is judged on identity only',"if(record.filmId===null||record.state)return film;","if(record.filmId===null||record.state)return {id:record.id,storedId:record.storedId};"],
 ['only a trusted claim proves an id',"record.externalIds?.find(item=>item.scheme===scheme&&item.trusted&&!item.conflicting)","record.externalIds?.find(item=>item.scheme===scheme)"],
 ['an unreadable domain is unknown',"if(live.unavailable[code])subsystems[name]","if(false)subsystems[name]"],
];
const original=fs.readFileSync('src/admin/health.js','utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in src/admin/health.js');
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-health.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({ADMIN_LIVE_HEALTH_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('admin-live-health-mutation: ok ('+MUTANTS.length+' mutants killed)');
