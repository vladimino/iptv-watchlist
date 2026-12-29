// AIR-1277: the offline resolver replay runs the real scorer and gate over a synthetic pinned dataset and holds a rule that produces a false positive, a
// regression or an unlabelled automatic decision.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {RESOLVER_FILES,SLOT_FILE,classify,compareResults,observationsSha256,runReplay} from '../scripts/discovery-resolver-replay.mjs';

const dir='fixtures/discovery-resolver-replay/';
const dataset=JSON.parse(fs.readFileSync(dir+'dataset.json','utf8')),labels=JSON.parse(fs.readFileSync(dir+'labels.json','utf8'));
const byKey=results=>Object.fromEntries(results.items.map(row=>[row.key,row]));

// The harness mirrors the composition of the paged candidate loop. If these lines move, the mirror in the script has to move with them.
const discovery=fs.readFileSync('src/discovery.js','utf8');
for(const line of [
 "let candidates=knownScorerCandidates(aliasIndex,candidate);",
 "const searched=rejectedTop||!catalogAnswersTitle(score);",
 "let gate=gateScoredCandidate(pinned,source,candidate,score,decisions,films,now);",
 "if(gate.outcome==='needs_verification'&&score.status==='accepted'&&score.acceptedTmdbId&&!ownerRejected(previous,score.acceptedTmdbId)){",
 "({gate,namesakes}=await describedGate(query,candidate,extra=>gateScoredCandidate(pinned,source,candidate,score,decisions,films,now,{...extra,tmdbDetail:tmdbDetailFromMovie(movie),competitors:detailCompetitors(aliasIndex,candidate,score.acceptedTmdbId,structuralCompetitorForms(score)),newFilm:!knownTmdb.has(String(movie.id))&&!films['tmdb_'+movie.id]})));",
 "movie=await query('movie/'+score.acceptedTmdbId+'?language=ru-RU&append_to_response=credits,translations,alternative_titles');",
 "for(const film of [...Object.values(films),...watchlist])indexFilm(film);"
])assert.ok(discovery.includes(line),'the replay mirrors a line that src/discovery.js no longer has: '+line);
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
 'тихая гавань у дальнего моря|2001':['held','stale_generation']
};
for(const [key,[klass,reason]] of Object.entries(expected))assert.deepEqual([rows[key].outcome.class,rows[key].outcome.reason],[klass,reason],key);
// A missing recorded TMDB answer is neither a resolution nor a hold.
const gap=rows['фильм без записанного поиска|'];
assert.equal(gap.outcome.class,'insufficient');
assert.equal(gap.requests.missing.length,1);
assert.match(gap.requests.missing[0],/^search\/movie\?/);
// Slots are attached one by one: the 155 minute broadcast of the mixed observation stays unassigned.
assert.deepEqual(rows['выход 8|2025'].slots.map(slot=>[slot.minutes,slot.eligible]),[[95,true],[155,false]]);
assert.ok(rows['оранжерея|2017'].descriptionMatch>=0.9,'ADR 0316 is exercised');
assert.equal(classify(rows['выход 8|2025'],labels.labels['выход 8|2025']),'correct');
assert.equal(classify(rows['выход 8|2025'],{...labels.labels['выход 8|2025'],slots:[],allSlots:undefined}),'unknown','an unchecked slot is not correct');

// The same version against itself: no change, and the coverage gap alone holds.
const same=compareResults(e0,e0,labels);
assert.equal(same.changed.length,0);
assert.deepEqual(same.hold,[{key:'фильм без записанного поиска|',why:'insufficient_coverage'}]);
assert.deepEqual(same.metrics.new.all.precision,{numerator:3,denominator:3});
assert.deepEqual(same.metrics.new.all.coverage,{numerator:3,denominator:13});
assert.deepEqual(same.metrics.new.all.falseNegative,{numerator:4,denominator:7});
assert.equal(same.metrics.new.all.insufficient,1);
assert.ok(same.metrics.new.all.tmdbRequests>0);

// Label rules.
assert.throws(()=>compareResults(e0,e0,{...labels,observationsSha256:'0'}),/other observations/);
assert.throws(()=>compareResults(e0,e0,{...labels,labels:{'видеодром|':{verdict:'film',tmdbId:'900001',basis:'scorer'}}}),/label basis/);
await assert.rejects(runReplay({...dataset,observations:[{...dataset.observations[0],description:undefined}]}),/description was not captured/);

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
