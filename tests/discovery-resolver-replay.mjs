// AIR-1277: the offline resolver replay runs the real scorer and gate over a synthetic pinned dataset and holds a rule that produces a false positive, a
// regression or an unlabelled automatic decision.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {MIRRORED_SHA256,RESOLVER_FILES,SLOT_FILE,buildDataset,classify,compareResults,mirroredSha256,observationsSha256,runReplay,validateDataset} from '../scripts/discovery-resolver-replay.mjs';

const dir='fixtures/discovery-resolver-replay/';
const dataset=JSON.parse(fs.readFileSync(dir+'dataset.json','utf8')),labels=JSON.parse(fs.readFileSync(dir+'labels.json','utf8'));
const byKey=results=>Object.fromEntries(results.items.map(row=>[row.key,row]));

// The harness mirrors the composition of the paged chunk, pinned as exact blocks of src/discovery.js.
const discovery=fs.readFileSync('src/discovery.js','utf8');
assert.equal(mirroredSha256(discovery),MIRRORED_SHA256,'the candidate loop or the cheap pass changed: re-mirror it in replayObservation and update MIRRORED_SHA256');
assert.doesNotMatch(fs.readFileSync('scripts/discovery-resolver-replay.mjs','utf8'),/\bfetch\(|wrangler|BUCKET|\.prepare\(/);

const e0=await runReplay(dataset),rows=byKey(e0);
assert.deepEqual(await runReplay(dataset),e0,'a replay is deterministic');
const expected={
 'видеодром|':['held','ambiguous_short_title_without_year'],
 'тихая гавань у дальнего моря|':['resolved','tmdb_detail'],
 'глория|':['held','ambiguous_short_title_without_year'],
 '1984|':['held','ambiguous_short_title_without_year'],
 'вий|':['held','ambiguous_short_title_without_year'],
 'выход 8|2025':['resolved','tmdb_detail'],
 'дом|':['held','ambiguous_short_title_without_year'],
 'подводный мир океана|':['held','owner_rejected'],
 'старый маяк на холме|':['held','detail_runtime_mismatch'],
 'оранжерея|2017':['resolved','tmdb_detail'],
 'неснятая картина без года|':['held','new_film_year_unknown'],
 'хроника большой реки|2020':['held','documentary_excluded'],
 'тихая гавань у дальнего моря|2001':['held','stale_generation'],
 '20000 лье под водой|':['held','ambiguous_collision'],
 'голдфингер|1964':['resolved','tmdb_detail'],
 'большой концерт на площади|2019':['held','concert_recording']
};
for(const [key,[klass,reason]] of Object.entries(expected))assert.deepEqual([rows[key].outcome.class,rows[key].outcome.reason],[klass,reason],key);
// A missing recorded TMDB answer is neither a resolution nor a hold.
const gap=rows['фильм без записанного поиска|'];
assert.equal(gap.outcome.class,'insufficient');
assert.equal(gap.requests.missing.length,1);
assert.match(gap.requests.missing[0],/^search\/movie\?/);
// Slots are attached one by one: the 155 minute broadcast of the mixed observation stays unassigned.
assert.deepEqual(rows['выход 8|2025'].slots.map(slot=>[slot.minutes,slot.eligible]),[[95,true],[155,false]]);
// The 140 minute outlier neither anchors nor attaches.
assert.deepEqual([rows['голдфингер|1964'].anchor,rows['голдфингер|1964'].slots.map(slot=>slot.eligible)],[[110],[true,false]]);
assert.ok(rows['оранжерея|2017'].descriptionMatch>=0.9,'ADR 0316 is exercised');
assert.equal(classify(rows['выход 8|2025'],labels.labels['выход 8|2025']),'correct');
assert.equal(classify(rows['выход 8|2025'],{...labels.labels['выход 8|2025'],slots:[],allSlots:undefined}),'unknown','an unchecked slot is not correct');
const detached=results=>({...results,items:results.items.map(row=>({...row,slots:row.slots.map(slot=>({...slot,eligible:false,rule:null}))}))});
assert.equal(classify(detached(e0).items[1],labels.labels[e0.items[1].key]),'unattached','nothing attached is not correct');

// The same version against itself: no change, and the coverage gap alone holds.
const same=compareResults(e0,e0,labels);
assert.equal(same.changed.length,0);
assert.deepEqual(same.hold,[{key:'фильм без записанного поиска|',why:'insufficient_coverage'}]);
assert.deepEqual(same.metrics.new.all.precision,{numerator:4,denominator:4});
assert.deepEqual(same.metrics.new.all.coverage,{numerator:4,denominator:16});
assert.deepEqual(same.metrics.new.all.falseNegative,{numerator:4,denominator:8});
assert.deepEqual([same.metrics.new.queueStored.total,same.metrics.new.queueNew.total],[1,16]);
assert.equal(same.delta.all.regressions,0);

// A lost attachment is a regression, whether all broadcasts or one of two is lost.
const lost=compareResults(e0,detached(e0),labels);
assert.deepEqual(lost.hold.filter(item=>item.why==='regression').map(item=>item.key),['тихая гавань у дальнего моря|','выход 8|2025','оранжерея|2017','голдфингер|1964']);
assert.equal(lost.delta.all.regressions,4);
const patch=(results,key,change)=>({...results,items:results.items.map(row=>row.key===key?change(structuredClone(row)):row)});
const two=patch(e0,'выход 8|2025',row=>{row.slots[1].eligible=true;return row;});
const sameBoth={...labels,labels:{...labels.labels,'выход 8|2025':{...labels.labels['выход 8|2025'],slots:[]}}};
assert.ok(compareResults(two,e0,sameBoth).hold.some(item=>item.key==='выход 8|2025'&&item.why==='regression'));
// A wider anchor is a changed decision, held unless a broadcast of that length is labelled as the Film.
const widened=compareResults(e0,patch(e0,'выход 8|2025',row=>{row.anchor=[95,155];return row;}),labels);
assert.deepEqual(widened.changed.map(item=>item.key),['выход 8|2025']);
assert.ok(widened.hold.some(item=>item.why==='unproven_anchor'));
// A coverage gap in the base run holds too.
const gapped=patch(e0,'видеодром|',row=>{row.outcome={class:'insufficient',via:null,status:'insufficient_coverage',reason:'x',tmdbId:null};return row;});
assert.ok(compareResults(gapped,e0,labels).hold.some(item=>item.key==='видеодром|'&&item.why==='insufficient_coverage'));
assert.equal(same.metrics.new.all.insufficient,1);
assert.ok(same.metrics.new.all.tmdbRequests>0);

// Label rules.
assert.throws(()=>compareResults(e0,e0,{...labels,observationsSha256:'0'}),/other observations/);
assert.throws(()=>compareResults(e0,e0,{...labels,labels:{'видеодром|':{verdict:'film',tmdbId:'900001',basis:'scorer'}}}),/label basis/);
const first=dataset.observations[0],bad=change=>()=>validateDataset({...dataset,...change});
for(const field of ['title','rawTitles','description','seenInLatestSnapshot','lastSeenAt','lastAiring','storedDecision','confirmedTmdbId','categories','shows'])
 assert.throws(bad({observations:[{...first,[field]:undefined}]}),new RegExp(field+' was not captured'),field);
assert.throws(bad({observations:[{...first,shows:[{channel_id:'c',start_ms:1,end_ms:2}]}]}),/shows has the wrong shape/);
assert.throws(bad({catalogue:[{film_id:'tmdb_1',tmdb_id:'1',canonical_identity:'tmdb:1',title:'x'}]}),/id was not captured/);
assert.throws(bad({catalogue:[{...dataset.catalogue[0],tmdbId:undefined}]}),/tmdbId was not captured/);

// The query rows of the reference, as D1 returns them, make the same run as the dataset.
const text=value=>value==null?null:JSON.stringify(value);
const queried={
 authority:{programme_run_id:dataset.programmeRunId,generation:1,published_programme_run_id:dataset.programmeRunId},
 observations:dataset.observations.map(({key,shows,storedDecision,seenInLatestSnapshot,programmeRunId,tags,...payload})=>({observation_key:key,seen_in_latest:seenInLatestSnapshot?1:0,programme_run_id:programmeRunId??dataset.programmeRunId,payload_json:JSON.stringify({...payload,key}),decision_json:text(storedDecision)})),
 shows:dataset.observations.flatMap(item=>item.shows.map(show=>({observation_key:item.key,channel_id:show.channelId,channel:show.channelId,start_ms:show.start,end_ms:show.end}))),
 admissions:dataset.catalogue.map(film=>({film_id:film.id,tmdb_id:film.tmdbId,canonical_identity:film.canonicalIdentity,title:film.title,original:film.original,aliases:text(film.aliases),movie_titles:null,year:film.year,runtime:film.runtime,external_ids:null,conflicting_tmdb_ids:null})),
 report:[{ordinal:1,payload_json:'ms":[]}'},{ordinal:0,payload_json:'{"fil'}],
 tmdb:dataset.tmdb
};
const built=buildDataset(queried,{id:'built',now:dataset.now});
const outcomes=results=>results.items.map(row=>[row.key,row.outcome,row.slots,row.anchor]);
assert.deepEqual(outcomes(await runReplay(built)),outcomes(e0));
for(const [table,column] of [['observations','decision_json'],['observations','seen_in_latest'],['shows','start_ms'],['shows','channel'],['admissions','film_id']]){
 const broken=structuredClone(queried);delete broken[table][0][column];
 assert.throws(()=>buildDataset(broken,{id:'built',now:dataset.now}),new RegExp('column '+column+' is missing'),column);
}

// The observation is the stored payload whole, as production reads it. «Ночь #2» carries its year only in a raw title: series screening keeps the row,
// and a build that drops `rawTitles` would exclude it.
const night=rawTitles=>{
 const payload={key:'ночь 2|',title:'Ночь #2',rawTitles,normalizedTitle:'ночь 2',year:null,duration:95,durations:[95],seenInLatestSnapshot:true,airings:1};
 const start=Date.parse(dataset.now)+3600000;
 return buildDataset({...queried,observations:[{observation_key:payload.key,seen_in_latest:1,programme_run_id:dataset.programmeRunId,payload_json:JSON.stringify(payload),decision_json:null}],
  shows:[{observation_key:payload.key,channel_id:'c1',channel:'Канал 1',start_ms:start,end_ms:start+95*60000}]},{id:'night',now:dataset.now});
};
const [kept]=night(['Ночь #2 2019']).observations;
assert.deepEqual([kept.rawTitles,kept.airings,kept.shows[0].channel],[['Ночь #2 2019'],1,'Канал 1']);
const screening=async rawTitles=>(await runReplay(night(rawTitles))).items[0].outcome;
assert.notEqual((await screening(['Ночь #2 2019'])).class,'excluded');
assert.deepEqual([(await screening(['Ночь #2'])).class,(await screening(['Ночь #2'])).reason],['excluded','hash_number']);

// Changed versions of the resolver, compared with E0. Neither is a proposed rule.
const covered={...dataset,observations:dataset.observations.filter(item=>item.key!=='фильм без записанного поиска|')};
const coveredLabels={...labels,observationsSha256:observationsSha256(covered)};
const base=await runReplay(covered);
assert.equal(compareResults(base,base,coveredLabels).verdict,'no_blocker_observed');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'resolver-replay-'));
async function changedVersion(file,from,to){
 const code=fs.mkdtempSync(path.join(temp,'v-'));
 for(const name of [...RESOLVER_FILES,SLOT_FILE]){fs.mkdirSync(path.dirname(path.join(code,name)),{recursive:true});fs.copyFileSync(name,path.join(code,name));}
 const source=fs.readFileSync(path.join(code,file),'utf8');
 assert.ok(source.includes(from),'change target: '+from);
 fs.writeFileSync(path.join(code,file),source.replace(from,to));
 return runReplay(covered,{code});
}
try{
 // A version whose candidate loop or cheap pass differs from the mirrored one is refused, not replayed in the old order.
 for(const [from,to] of [
  ["    preview[candidate.key]=scorePreview(candidate,score,gate,proposed);","    if(!candidate.year&&gate.outcome==='detail_verified')gate={outcome:'needs_verification',reason:'x'};\n    preview[candidate.key]=scorePreview(candidate,score,gate,proposed);"],
  ["const rejectedTop=ownerRejected(previous,score.acceptedTmdbId);","const rejectedTop=false;"],
  ["(!stored||stored.status==='excluded_nonfilm')&&",""]
 ])await assert.rejects(changedVersion('src/discovery.js',from,to),/not the one this script mirrors/,from);
 // Dropping the short-title ban resolves a true film, and also a namesake the catalogue does not know and a number title labelled ambiguous: HOLD.
 const naive=compareResults(base,await changedVersion('src/domain/scored-resolution.js','return short||!unique?','return !unique?'),coveredLabels);
 assert.equal(naive.verdict,'HOLD');
 assert.deepEqual(naive.newCorrect,['видеодром|']);
 assert.deepEqual(naive.hold,[{key:'1984|',why:'unlabelled_automatic_decision'},{key:'дом|',why:'new_false_positive:wrong_film'}]);
 assert.deepEqual(naive.changed.map(item=>item.key).sort(),['1984|','видеодром|','дом|']);
 const strict=compareResults(base,await changedVersion('src/domain/scored-resolution.js','ACCEPT_SCORE=.82','ACCEPT_SCORE=1.01'),coveredLabels);
 assert.equal(strict.verdict,'HOLD');
 assert.ok(strict.hold.some(item=>item.why==='regression'));

 // The command line: a HOLD is a non-zero exit code.
 const file=name=>path.join(temp,name),cli=(...args)=>spawnSync(process.execPath,['scripts/discovery-resolver-replay.mjs',...args],{encoding:'utf8'});
 assert.equal(cli('run','--dataset',dir+'dataset.json','--out',file('e0.json')).status,0);
 const report=cli('compare','--base',file('e0.json'),'--new',file('e0.json'),'--labels',dir+'labels.json');
 assert.equal(report.status,1);
 assert.equal(JSON.parse(report.stdout).verdict,'HOLD');
 assert.equal(cli('hash','--dataset',dir+'dataset.json').stdout.trim(),labels.observationsSha256);
}finally{fs.rmSync(temp,{recursive:true,force:true});}
console.log('discovery resolver replay: ok');
