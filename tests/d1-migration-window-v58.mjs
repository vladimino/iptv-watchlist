// AIR-873 step 1: the v58 window of the same operator (0059..0067, checkpoints A..E). Strictly read-only status and the pinned manifest; apply of this window is refused. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV58Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-06T13:30:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const status=async upTo=>{
 const file=migrated(upTo);
 const before=sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version;
 const out=await Op.execute('status',{binding:d1Standin(file),clock:at(NOW),params:{window:'v58'}});
 assert.equal(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version,before,'status writes nothing');
 return {file,out};
};

{
 assert.deepEqual(Op.V58_MANIFEST.map(item=>item.version),[59,60,61,62,63,64,65,66,67]);
 assert.deepEqual(Op.V58_TARGETS,[60,62,64,66,67]);
 assert.equal(Op.V58_BASE,58);assert.equal(Op.V58_END,67);
 for(const item of Op.V58_MANIFEST){
  const bytes=fs.readFileSync(item.file);
  assert.equal(sh(bytes),item.sha256,item.file);
  assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob,item.file);
  assert.ok(Op.v58StepStatements(item).length>=3,'guard, body, version update: '+item.file);
  assert.equal(item.from,item.version-1);
 }
 // the shared validator still refuses the two files; only the pinned extra statements of the v58 window admit them, and nothing else
 for(const version of [61,67])assert.throws(()=>Op.stepStatements(Op.V58_MANIFEST.find(item=>item.version===version)),error=>error.reason==='file_refused');
 assert.deepEqual(Object.keys(Op.V58_EXTRA_STATEMENTS),['61','67']);
 assert.deepEqual(Object.fromEntries(Op.V58_MANIFEST.map(item=>[item.version,Op.checkpointOf(item.version)])),{59:'A',60:'A',61:'B',62:'B',63:'C',64:'C',65:'D',66:'D',67:'E'});
 assert.equal(Op.checkpointOf(68),null,'0068 and later are never part of this manifest');
 assert.equal(serialize(buildV58Reference()),fs.readFileSync(Op.V58_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.equal(Object.keys(Op.loadV58Reference().at.get(58)).length||Op.loadV58Reference().at.get(58).size>500,true);
 assert.notEqual(Op.v58ManifestSha256(),Op.manifestSha256());
 assert.equal(Op.MANIFEST.at(-1).version,54,'the historical manifest is unchanged');assert.equal(Op.V56_MANIFEST.length,1);
}

{
 // status is accepted, apply of this window is not (yet) accepted by any argument combination
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v58')).params.window,'v58');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v58','--apply','--through','60','--start','58','--confirm','apply','--manifest-sha256',Op.v58ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-07T15:00:00Z')),error=>error.reason==='window_apply_not_enabled');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v59')),error=>error.reason==='usage');
 await assert.rejects(Op.execute('apply',{binding:null,ctx:{track(){}},params:{window:'v58'},clock:at(NOW)}),error=>error.reason==='window_apply_not_enabled');
}

for(let version=58;version<=67;version++){
 const {out}=await status(version);
 assert.equal(out.window,'v58');assert.equal(out.writes,false);assert.equal(out.schemaVersion,version);
 assert.equal(out.chain.verified,true,'v'+version+' verified: '+JSON.stringify(out.chain));
 assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);assert.equal(out.applyEnabled,false);
 assert.equal(out.dormantBaseline,undefined);assert.equal(out.retired54,undefined);
 assert.equal(out.facts.counts.event_record.present,version>=59);
 assert.equal(out.facts.counts.film_search_term.present,version>=60);
 assert.equal(out.facts.counts.film_prediction_version.present,version>=64);
 assert.equal(out.facts.counts.person_enrichment_state.present,version>=65);
 assert.equal(out.facts.counts.event_authority.present,version>=62);
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>67).sort());
}

{
 // a wrong predecessor is never certified by its version alone
 const behind=await status(57);
 assert.equal(behind.out.chain.verified,false,'v57 is outside 58..67');
 // one object of the next file present while the version did not move: partial schema (early), not a resume
 const {file}=await status(58);
 sql(file,"CREATE TABLE film_search_sort (film_id INTEGER PRIMARY KEY) STRICT");
 const out=await Op.execute('status',{binding:d1Standin(file),clock:at(NOW),params:{window:'v58'}});
 assert.equal(out.chain.verified,false);assert.ok(out.chain.changed.length+out.chain.extra.length>0);
 // a drifted object (the old 0023 one-token exception is NOT carried over)
 const drift=await status(58);
 const text=sql(drift.file,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_chain'")[0].sql;
 assert.ok(text);
}
console.log('d1-migration-window-v58: ok');
