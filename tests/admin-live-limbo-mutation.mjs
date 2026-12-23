// AIR-1030: mutation check of live Limbo. Each mutant is the built bundle with ONE rule of src/admin/limbo.js removed or inverted; tests/admin-live-limbo.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 ['the next page is judged at the clock of the first','nowMs=first.now;',''],
 ['the next page starts after the cursor key','cursor,now:nowMs,compare:','cursor:null,now:nowMs,compare:'],
 ['no programme document is read','programmeInputs:false,health:true});\n const nowIso=new Date(nowMs)','programmeInputs:true,health:true});\n const nowIso=new Date(nowMs)'],
 ['the TMDB claim is the canonical identity','canonicalIdentity:tmdb(record),',''],
 ['an unreadable domain is unread',"context.unread.push({subsystem:name,evidence:'unreadable'})",'null'],
 ['a held authority keeps its typed refusal',"snapshot=await adminLimboLoad(env,nowMs);}\n catch(error){const refused=adminStorageRefusal(error);if(refused)return refused;","snapshot=await adminLimboLoad(env,nowMs);}\n catch(error){"],
];
MUTANTS.push(
 ['the action queue refuses a later page it cannot judge',"if(cursor&&filter.attention==='now'&&snapshot.coordination?.judged!==true)","if(false)"],
 ['a walk that began with observations refuses a page without them',"if(cursor&&observed&&filter.kind!=='film'&&!readable)","if(false)"],
 ['a page refuses a fact domain its walk could read',"for(const name of unreadNow)if(","for(const name of [])if("],
);
const original=fs.readFileSync('src/admin/limbo.js','utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in src/admin/limbo.js');
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-limbo.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({ADMIN_LIVE_LIMBO_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('admin-live-limbo-mutation: ok ('+MUTANTS.length+' mutants killed)');
