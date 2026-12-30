// AIR-1277. Offline replay of the Discovery resolver's identity decision over a pinned JSON dataset. It runs the real scorer, gate and resolver helpers of one
// code version (working tree, `--ref <git ref>` or `--code <dir>`), so two versions compare on the same facts. No network, no D1, no TMDB: TMDB answers are
// recorded inputs, and a missing one makes the observation `insufficient`, never resolved and never held.
// Contract: docs/reference/domain/discovery-resolver-replay.md.
//
//   node scripts/discovery-resolver-replay.mjs build --rows rows.json --id <id> --now <ISO> --out d.json
//   node scripts/discovery-resolver-replay.mjs hash --dataset d.json
//   node scripts/discovery-resolver-replay.mjs run --dataset d.json [--ref <ref>|--code <dir>] --out results.json
//   node scripts/discovery-resolver-replay.mjs compare --base base.json --new new.json --labels labels.json [--e0 e0.json] [--out report.json]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const RESOLVER_FILES=['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'];
export const SLOT_FILE='src/domain/slot-evidence.js';
// A label must come from evidence that does not depend on the resolver: the scorer, a machine decision and `confirmedTmdbId` are not label sources.
export const LABEL_BASES=['owner_review','programme_metadata','external_reference','manual_research'];
const VERDICTS=['film','not_film','ambiguous','unknown'];
const DETAIL_QUERY='?language=ru-RU&append_to_response=credits,translations,alternative_titles';
export const detailPath=id=>'movie/'+id+DETAIL_QUERY;

const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
function stable(value){
 if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable(value[key])).join(',')+'}';
 return JSON.stringify(value??null);
}
// The rows of the reference queries (Q0, Q2 to Q5), exactly as D1 returns them, into a dataset. A missing column is refused.
export function buildDataset(rows,{id,now}){
 const column=(row,name)=>{if(!Object.hasOwn(row,name))throw new Error('column '+name+' is missing from a query result');return row[name];};
 const json=(text,fallback)=>text==null?fallback:typeof text==='string'?JSON.parse(text):text;
 const programmeRunId=column(rows.authority,'programme_run_id');
 const shows=new Map();
 for(const row of rows.shows){
  const key=column(row,'observation_key'),list=shows.get(key)||[];
  list.push({channelId:column(row,'channel_id'),channel:column(row,'channel'),start:column(row,'start_ms'),end:column(row,'end_ms')});shows.set(key,list);
 }
 const observations=rows.observations.map(row=>{
  const key=column(row,'observation_key'),payload=json(column(row,'payload_json')),seen=column(row,'seen_in_latest'),run=column(row,'programme_run_id');
  for(const field of ['title','normalizedTitle','year','durations'])if(payload?.[field]===undefined)throw new Error(key+': payload_json has no '+field);
  // Production reads the stored payload whole (`observationFromRow`), so every field of it is carried: a list of picked names drops what a later rule reads.
  // The payload is the whole record of the scan, so a field it omits is one the programme did not have. The dataset's own fields never come from it.
  const {tags,programmeRunId:_run,storedDecision:_stored,...record}=payload;
  return {...record,key,duration:payload.duration??null,description:payload.description??null,
   rawTitles:payload.rawTitles??[],categories:payload.categories??[],confirmedTmdbId:payload.confirmedTmdbId==null?null:String(payload.confirmedTmdbId),
   seenInLatestSnapshot:seen==null?null:!!seen,lastSeenAt:payload.lastSeenAt??null,lastAiring:payload.lastAiring??null,shows:shows.get(key)||[],
   storedDecision:json(column(row,'decision_json'),null),...(run===programmeRunId?{}:{programmeRunId:run})};
 });
 const film=value=>({id:String(value.id),tmdbId:value.tmdbId==null?null:String(value.tmdbId),canonicalIdentity:value.canonicalIdentity??null,title:value.title,original:value.original??null,
  aliases:value.aliases??[],movieTitles:value.movieTitles??[],year:value.year??null,runtime:value.runtime??null,externalIds:value.externalIds??[],conflictingTmdbIds:value.conflictingTmdbIds??[]});
 const catalogue=rows.admissions.map(row=>film({id:column(row,'film_id'),tmdbId:column(row,'tmdb_id'),canonicalIdentity:column(row,'canonical_identity'),title:column(row,'title'),original:column(row,'original'),
  aliases:json(column(row,'aliases'),[]),movieTitles:json(column(row,'movie_titles'),[]),year:column(row,'year'),runtime:column(row,'runtime'),externalIds:json(column(row,'external_ids'),[]),conflictingTmdbIds:json(column(row,'conflicting_tmdb_ids'),[])}));
 if(new Set(catalogue.map(item=>item.id)).size!==catalogue.length)throw new Error('a catalogue film was read twice');
 const chunks=[...rows.report].sort((a,b)=>Number(a.ordinal)-Number(b.ordinal));
 if(!chunks.length||chunks.some((row,index)=>Number(column(row,'ordinal'))!==index))throw new Error('the programme report chunks are not complete');
 const report=JSON.parse(chunks.map(row=>column(row,'payload_json')).join(''));
 if(!Array.isArray(report?.films))throw new Error('the programme report has no films');
 return validateDataset({schemaVersion:1,id,now,programmeRunId,catalogue,watchlist:report.films.map(film),observations,tmdb:rows.tmdb??{}});
}

// The hash that pins labels: the observations only, so recording more TMDB answers does not invalidate a label.
export function observationsSha256(dataset){
 return sha(stable([...dataset.observations].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)));
}
// The split is derived from the title, not chosen: a title cannot sit in both the tuning set and the holdout.
export function splitOf(observation){
 if(observation.tags?.includes('negative'))return 'negative';
 return parseInt(sha(String(observation.normalizedTitle)).slice(0,2),16)%5===0?'holdout':'tune';
}

// The composition this script mirrors: the alias index, the cheap pass and the candidate loop of the paged chunk, as exact text. A version whose blocks
// differ is refused, not replayed with the old order: re-mirror the change in `replayObservation` and update the hash in the same commit.
export const MIRRORED_SHA256='65502d6274b13561303cfacdd245c6c8f33580b050096252674e441bed4c11fa';
const MIRRORED_BLOCKS=[
 [' const indexFilm=film=>{','\n'],
 [' for(const film of [...Object.values(films),...watchlist])indexFilm(film);','\n'],
 ['  const reason=screenedNonfilmReason(candidate,stored);','  pending.push(candidate);'],
 [' if(!error)for(const candidate of pending){',' if(starved.length&&']
];
export function mirroredSha256(discoverySource){
 const at=discoverySource.indexOf('async function resolvePagedDiscoveryChunk(');
 if(at<0)throw new Error('the paged chunk is not in src/discovery.js');
 return sha(MIRRORED_BLOCKS.map(([from,to])=>{
  const start=discoverySource.indexOf(from,at),end=start<0?-1:discoverySource.indexOf(to,start+from.length);
  if(end<0)throw new Error('a mirrored block is not in src/discovery.js: '+from.trim());
  return discoverySource.slice(start,end);
 }).join('\u0000'));
}

const isText=value=>typeof value==='string'&&value!=='';
const isNullable=(value,test)=>value===null||test(value);
const OBSERVATION_FIELDS={
 title:isText,rawTitles:v=>Array.isArray(v)&&v.every(isText),normalizedTitle:isText,year:v=>isNullable(v,Number.isInteger),duration:v=>isNullable(v,Number.isFinite),
 durations:v=>Array.isArray(v)&&v.every(Number.isFinite),description:v=>isNullable(v,x=>typeof x==='string'),categories:Array.isArray,
 confirmedTmdbId:v=>isNullable(v,isText),seenInLatestSnapshot:v=>isNullable(v,x=>typeof x==='boolean'),lastSeenAt:v=>isNullable(v,x=>Number.isFinite(Number(x))),
 lastAiring:v=>isNullable(v,x=>Number.isFinite(Number(x))),storedDecision:v=>isNullable(v,x=>typeof x==='object'&&!Array.isArray(x)),
 shows:v=>Array.isArray(v)&&v.length>0&&v.every(show=>isText(show?.channelId)&&Number.isFinite(show.start)&&Number.isFinite(show.end))
};
const FILM_FIELDS={id:isText,title:isText,original:v=>isNullable(v,x=>typeof x==='string'),aliases:Array.isArray,year:v=>isNullable(v,Number.isFinite),runtime:v=>isNullable(v,Number.isFinite)};
// An absent field or a field of another shape is a capture error: a replay over it would compare two versions on facts neither of them would see.
function checkFields(problems,name,record,fields){
 for(const [field,test] of Object.entries(fields)){
  if(record?.[field]===undefined)problems.push(name+': '+field+' was not captured');
  else if(!test(record[field]))problems.push(name+': '+field+' has the wrong shape');
 }
}

export function validateDataset(dataset){
 const problems=[];
 if(dataset?.schemaVersion!==1)problems.push('schemaVersion must be 1');
 if(!Number.isFinite(Date.parse(dataset?.now)))problems.push('now must be an ISO time');
 if(!dataset?.programmeRunId)problems.push('programmeRunId is required');
 if(!Array.isArray(dataset?.catalogue))problems.push('catalogue must be a list');
 if(!Array.isArray(dataset?.watchlist))problems.push('watchlist must be a list');
 if(!dataset?.tmdb||typeof dataset.tmdb!=='object')problems.push('tmdb must be an object keyed by request path');
 const seen=new Set();
 for(const item of dataset?.observations||[]){
  if(!item?.key||seen.has(item.key))problems.push('missing or duplicate observation key: '+item?.key);
  seen.add(item?.key);
  // `null` means the programme has none; an absent field means it was not captured, which the gate cannot tell apart.
  checkFields(problems,item?.key,item,OBSERVATION_FIELDS);
 }
 for(const film of Array.isArray(dataset?.catalogue)?dataset.catalogue:[])checkFields(problems,'catalogue '+(film?.id??film?.film_id),film,{...FILM_FIELDS,tmdbId:isText});
 for(const film of Array.isArray(dataset?.watchlist)?dataset.watchlist:[])checkFields(problems,'watchlist '+film?.id,film,{...FILM_FIELDS,tmdbId:v=>isNullable(v,isText)});
 if(Array.isArray(dataset?.catalogue)&&!dataset.catalogue.length)problems.push('catalogue is empty');
 if(!seen.size)problems.push('observations are empty');
 if(problems.length)throw new Error('invalid dataset: '+problems.slice(0,20).join('; ')+(problems.length>20?'; and '+(problems.length-20)+' more':''));
 return dataset;
}

export function loadResolver({ref=null,code=null}={}){
 if(ref&&code)throw new Error('use either ref or code, not both');
 const read=file=>ref?execFileSync('git',['show',ref+':'+file],{cwd:ROOT,encoding:'utf8',maxBuffer:64*1024*1024}):fs.readFileSync(path.join(code||ROOT,file),'utf8');
 const context=vm.createContext({URLSearchParams}),slots=vm.createContext({}),files={};
 for(const file of RESOLVER_FILES){const source=read(file);files[file]=sha(source);vm.runInContext(source,context,{filename:file});}
 if(mirroredSha256(read('src/discovery.js'))!==MIRRORED_SHA256)throw new Error('the candidate loop of this version is not the one this script mirrors: replay it with the script of its own commit');
 const slotSource=read(SLOT_FILE);files[SLOT_FILE]=sha(slotSource);
 vm.runInContext(slotSource.replace(/^export /gm,''),slots,{filename:SLOT_FILE});
 let commit=null,dirty=null;
 if(!code)try{
  commit=execFileSync('git',['rev-parse',ref||'HEAD'],{cwd:ROOT,encoding:'utf8'}).trim();
  dirty=ref?false:execFileSync('git',['status','--porcelain','--',...RESOLVER_FILES,SLOT_FILE],{cwd:ROOT,encoding:'utf8'}).trim()!=='';
 }catch{/* not a git checkout: the file hashes still identify the version */}
 const call=(target,name,args)=>{target.__args=args;return vm.runInContext(name+'(...__args)',target);};
 return {version:{ref,commit,dirty,files},call:(name,...args)=>call(context,name,args),slot:(name,...args)=>call(slots,name,args)};
}

// The alias index of the chunk: catalogue first, then watchlist, one entry per TMDB id under each title key (mirrors `indexFilm` in src/discovery.js).
function buildAliasIndex(live,films){
 const index=new Map();
 for(const film of films){
  if(!film?.tmdbId)continue;
  for(const alias of new Set([film.title,film.original,...(film.aliases||[])])){
   const key=live.call('epgTitleParts',alias).normalizedTitle;
   if(!key)continue;
   const entries=index.get(key)||new Map();entries.set(String(film.tmdbId),film);index.set(key,entries);
  }
 }
 return index;
}

const slotMinutes=show=>Math.round((Number(show.end)-Number(show.start))/60000);

// One observation through the candidate loop of the paged chunk, as a first evaluation: the stored attempt state is dropped, the owner's markers stay.
export async function replayObservation(live,dataset,item,shared){
 const now=Date.parse(dataset.now);
 const candidate={...plain(item),key:item.key};delete candidate.storedDecision;delete candidate.tags;delete candidate.programmeRunId;
 const source={programmeRunId:item.programmeRunId??dataset.programmeRunId},env={epgPin:{programmeRunId:dataset.programmeRunId}};
 const {films,knownTmdb,aliasIndex}=shared;
 const stored=item.storedDecision||null;
 const markers=plain(live.call('ownerMarkerCarry',stored)),previous=Object.keys(markers).length?markers:undefined;
 const decisions=previous?{[candidate.key]:previous}:{};
 const requests={used:[],missing:[]};
 const query=async request=>{
  if(!Object.hasOwn(dataset.tmdb,request)){requests.missing.push(request);throw Object.assign(new Error('missing recorded TMDB answer'),{coverage:true});}
  requests.used.push(request);return plain(dataset.tmdb[request]);
 };
 const row={key:item.key,split:splitOf(item),outcome:null,score:null,searched:false,considered:[],competitors:[],anchor:[],slots:[],requests,
  stored:stored?{status:stored.status??null,reason:stored.reason??null,terminal:!!stored.terminalReason,reachableNow:live.call('discoveryPassTakes',candidate,plain(stored),now)}:null};
 const held=(status,reason,klass='held')=>{row.outcome={class:klass,via:null,status,reason,tmdbId:null};return row;};
 const attach=(decision,via,reason)=>{
  row.outcome={class:'resolved',via,status:'verified',reason,tmdbId:String(decision.tmdbId)};
  row.anchor=decision.anchor||[];
  row.slots=candidate.shows.map(show=>{
   const verdict=live.slot('slotEligibility',decision,show,live.slot('slotScanConfirmation',candidate,show));
   return {channelId:show.channelId,start:show.start,minutes:slotMinutes(show),eligible:verdict.eligible,rule:verdict.rule};
  });
  return row;
 };
 const screened=live.call('screenedNonfilmReason',candidate,previous);
 if(screened)return held('excluded_nonfilm',screened,'excluded');
 // The cheap pass of the chunk: an id the scan confirmed on every slot needs no scoring.
 const confirmed=candidate.confirmedTmdbId;
 if(confirmed&&!live.call('ownerRejected',previous,confirmed)&&!(live.call('ownerPolicyExcludedTmdb',confirmed)&&!films['tmdb_'+confirmed]))return attach({status:'verified',tmdbId:String(confirmed),identitySource:'known_epg_alias'},'known_epg_alias','scan_confirmed');
 if(!live.call('resolutionActionability',candidate,previous,now))return held('not_actionable',live.call('candidateActivity',candidate,now),'excluded');
 try{
  let candidates=plain(live.call('knownScorerCandidates',aliasIndex,candidate));
  const observation={key:candidate.key,title:candidate.title,normalizedTitle:candidate.normalizedTitle,year:candidate.year??null,duration:candidate.duration??null,durations:candidate.durations};
  const scoreNow=()=>plain(live.call('scoreFilmResolution',{observation,candidates}));
  let score=scoreNow();
  row.searched=!!live.call('ownerRejected',previous,score.acceptedTmdbId)||!live.call('catalogAnswersTitle',score);
  if(row.searched){candidates=[...candidates,...plain(await live.call('scoredSearchCandidates',query,candidate))];score=scoreNow();}
  row.score={status:score.status,reason:score.reason,score:score.score,acceptedTmdbId:score.acceptedTmdbId};
  row.considered=score.considered.map(c=>({tmdbId:c.tmdbId,score:c.score,title:c.title.source,year:c.year.relation,runtime:c.runtime.relation,distanceMinutes:c.runtime.distanceMinutes,contradictions:c.contradictions}));
  if(live.call('ownerRejected',previous,score.acceptedTmdbId))return held('no_confident_match','owner_rejected');
  const gateWith=(subject,scored,extra={})=>live.call('gateScoredCandidate',env,source,subject,scored,decisions,films,now,extra);
  let gate=plain(gateWith(candidate,score)),movie=null,namesakes=null;
  if(gate.outcome==='needs_verification'&&score.status==='accepted'&&score.acceptedTmdbId){
   movie=await query(detailPath(score.acceptedTmdbId));
   const competitors=()=>live.call('detailCompetitors',aliasIndex,candidate,score.acceptedTmdbId,live.call('structuralCompetitorForms',score));
   row.competitors=plain(competitors()).map(film=>({tmdbId:film.tmdbId,year:film.year}));
   const described=await live.call('describedGate',query,candidate,extra=>gateWith(candidate,score,{...extra,tmdbDetail:live.call('tmdbDetailFromMovie',movie),competitors:competitors(),newFilm:!knownTmdb.has(String(movie.id))&&!films['tmdb_'+movie.id]}));
   gate=plain(described.gate);namesakes=described.namesakes;
   row.newFilm=!knownTmdb.has(String(movie.id))&&!films['tmdb_'+movie.id];
  }
  if(gate.outcome==='detail_verified'){
   const anchor=plain(live.call('verifiedAnchor',env,source,candidate,candidates,observation,movie,decisions,films,now,aliasIndex,namesakes));
   row.descriptionMatch=gate.transition.detail.descriptionMatch??null;
   return attach({status:'verified',tmdbId:String(movie.id),identitySource:'tmdb_detail',anchor},'detail_verified',gate.reason);
  }
  if(gate.outcome==='trusted_acceptance')return attach({status:'verified',tmdbId:gate.transition.tmdbId,identitySource:'tmdb_detail',anchor:[]},'trusted_acceptance',gate.reason);
  if(gate.outcome==='candidate_decision')return held(gate.candidateDecision.status,gate.candidateDecision.reason??gate.reason);
  return held(gate.outcome,gate.reason);
 }catch(error){
  if(!error?.coverage)throw error;
  return held('insufficient_coverage',requests.missing[0],'insufficient');
 }
}

export async function runReplay(dataset,options={}){
 validateDataset(dataset);
 const live=loadResolver(options);
 const films=Object.fromEntries(plain(dataset.catalogue).map(film=>[String(film.id),film])),watchlist=plain(dataset.watchlist);
 const shared={films,knownTmdb:new Map(watchlist.filter(f=>f.tmdbId).map(f=>[String(f.tmdbId),String(f.id)])),aliasIndex:buildAliasIndex(live,[...Object.values(films),...watchlist])};
 const items=[];
 for(const item of dataset.observations)items.push(await replayObservation(live,dataset,item,shared));
 return {schemaVersion:1,datasetId:dataset.id??null,observationsSha256:observationsSha256(dataset),datasetSha256:sha(stable(dataset)),version:live.version,items};
}

export function validateLabels(labels,results){
 if(labels?.observationsSha256!==results.observationsSha256)throw new Error('labels were made for other observations (observationsSha256 differs)');
 for(const [key,label] of Object.entries(labels.labels||{})){
  if(!VERDICTS.includes(label?.verdict))throw new Error(key+': unknown verdict');
  if(label.verdict==='unknown')continue;
  if(!LABEL_BASES.includes(label.basis))throw new Error(key+': label basis must be one of '+LABEL_BASES.join(', '));
  if(label.verdict==='film'&&!label.tmdbId)throw new Error(key+': a film label needs tmdbId');
 }
 return labels.labels||{};
}

const WRONG=['wrong_film','wrong_not_film','wrong_slot'];
const slotVerdict=(label,slot)=>(label?.slots||[]).find(item=>String(item.channelId)===String(slot.channelId)&&Number(item.start)===Number(slot.start))?.verdict??label?.allSlots??'unknown';
export function classify(row,label){
 const outcome=row.outcome;
 if(outcome.class==='insufficient')return 'insufficient';
 if(outcome.class!=='resolved'){
  if(label?.verdict==='film')return 'missed';
  return label&&label.verdict!=='unknown'?'held_ok':'held_unlabelled';
 }
 if(!label||label.verdict==='unknown'||label.verdict==='ambiguous')return 'unknown';
 if(label.verdict==='not_film')return 'wrong_not_film';
 if(String(label.tmdbId)!==outcome.tmdbId)return 'wrong_film';
 const verdicts=row.slots.filter(slot=>slot.eligible).map(slot=>slotVerdict(label,slot));
 if(verdicts.includes('other'))return 'wrong_slot';
 // The right Film with no broadcast attached has proven nothing about an attachment.
 if(!verdicts.length)return 'unattached';
 return verdicts.every(verdict=>verdict==='same')?'correct':'unknown';
}

const SPLITS={all:()=>true,tune:row=>row.split==='tune',holdout:row=>row.split==='holdout',negative:row=>row.split==='negative',
 // The queue that exists (a stored decision) apart from observations the resolver has not judged yet.
 queueStored:row=>!!row.stored,queueNew:row=>!row.stored};

export function metrics(results,labels){
 const out={};
 for(const [split,member] of Object.entries(SPLITS)){
  const rows=results.items.filter(member),kinds=rows.map(row=>classify(row,labels[row.key]));
  const count=name=>kinds.filter(kind=>kind===name).length,wrong=kinds.filter(kind=>WRONG.includes(kind)).length;
  const resolved=rows.filter(row=>row.outcome.class==='resolved').length,evaluated=rows.length-count('insufficient');
  const filmLabels=rows.filter(row=>labels[row.key]?.verdict==='film'&&row.outcome.class!=='insufficient').length;
  out[split]={total:rows.length,evaluated,resolved,correct:count('correct'),wrongFilm:count('wrong_film'),wrongNotFilm:count('wrong_not_film'),wrongSlot:count('wrong_slot'),unattached:count('unattached'),unknown:count('unknown'),insufficient:count('insufficient'),
   precision:{numerator:count('correct'),denominator:count('correct')+wrong},
   coverage:{numerator:resolved,denominator:evaluated},
   unresolved:{numerator:evaluated-resolved,denominator:evaluated},
   falseNegative:{numerator:count('missed'),denominator:filmLabels},
   tmdbRequests:rows.reduce((sum,row)=>sum+row.requests.used.length+row.requests.missing.length,0),
   attachedSlots:rows.reduce((sum,row)=>sum+row.slots.filter(slot=>slot.eligible).length,0)};
 }
 return out;
}

const attached=row=>row.slots.filter(slot=>slot.eligible);
// The anchor is part of the decision: it decides which later broadcasts attach.
const signature=row=>stable({outcome:row.outcome,anchor:row.anchor,slots:attached(row).map(slot=>[slot.channelId,slot.start])});
// Broadcasts labelled as this Film that the base attached and the new version does not.
function lostSlots(old,row,label){
 if(label?.verdict!=='film'||old.outcome.tmdbId!==String(label.tmdbId))return [];
 const kept=new Set(row.outcome.tmdbId===old.outcome.tmdbId?attached(row).map(slot=>slot.channelId+'|'+slot.start):[]);
 return attached(old).filter(slot=>slotVerdict(label,slot)==='same'&&!kept.has(slot.channelId+'|'+slot.start));
}
// An anchor duration the base did not have is proven only by a broadcast of that length labelled as the same Film.
function unprovenAnchor(old,row,label){
 return row.anchor.filter(minutes=>!old.anchor.includes(minutes)&&!row.slots.some(slot=>slot.minutes===minutes&&slotVerdict(label,slot)==='same'));
}

export function compareResults(base,next,labelFile){
 if(base.observationsSha256!==next.observationsSha256)throw new Error('the two runs used different observations');
 if(base.datasetSha256!==next.datasetSha256)throw new Error('the two runs used different dataset files: rerun both on one file');
 const labels=validateLabels(labelFile,base),before=new Map(base.items.map(row=>[row.key,row]));
 const changed=[],hold=[],regressions=new Set(),newCorrect=new Set(),newFalsePositive=new Set();
 for(const row of next.items){
  const old=before.get(row.key);
  if(!old)throw new Error('key missing in the base run: '+row.key);
  const label=labels[row.key]??null,oldKind=classify(old,label),newKind=classify(row,label),differs=signature(old)!==signature(row);
  // A gap on either side hides what changed.
  if(oldKind==='insufficient'||newKind==='insufficient')hold.push({key:row.key,why:'insufficient_coverage'});
  if(!differs)continue;
  const lost=lostSlots(old,row,label),anchor=unprovenAnchor(old,row,label);
  changed.push({key:row.key,split:row.split,label,oldKind,newKind,old:old.outcome,new:row.outcome,score:row.score,considered:row.considered,competitors:row.competitors,slots:row.slots,lostSlots:lost,oldAnchor:old.anchor,anchor:row.anchor,descriptionMatch:row.descriptionMatch??null,requests:row.requests,stored:row.stored});
  const flag=why=>hold.push({key:row.key,why});
  if(WRONG.includes(newKind)){flag('new_false_positive:'+newKind);newFalsePositive.add(row.key);}
  if((oldKind==='correct'&&newKind!=='correct')||lost.length){flag('regression');regressions.add(row.key);}
  if(newKind==='unknown')flag('unlabelled_automatic_decision');
  if(newKind==='unattached')flag('automatic_decision_without_attachment');
  // The other kinds of a resolution are held already.
  if(newKind==='correct'&&anchor.length)flag('unproven_anchor');
  if(newKind==='correct'&&oldKind!=='correct')newCorrect.add(row.key);
 }
 const delta=Object.fromEntries(Object.entries(SPLITS).map(([split,member])=>{
  const keys=new Set(next.items.filter(member).map(row=>row.key)),count=set=>[...set].filter(key=>keys.has(key)).length;
  return [split,{regressions:count(regressions),newCorrect:count(newCorrect),newFalsePositive:count(newFalsePositive),changed:changed.filter(item=>keys.has(item.key)).length}];
 }));
 return {
  // `no_blocker_observed` is not a GO: the rule still needs independent review and the owner's consent.
  verdict:hold.length?'HOLD':'no_blocker_observed',hold,
  base:base.version,new:next.version,
  metrics:{base:metrics(base,labels),new:metrics(next,labels)},
  delta,
  newCorrect:[...newCorrect],
  changed
 };
}

async function main(argv){
 const [command,...rest]=argv,args={};
 for(let i=0;i<rest.length;i+=2){
  if(!rest[i]?.startsWith('--')||rest[i+1]===undefined)throw new Error('arguments are --name value pairs');
  args[rest[i].slice(2)]=rest[i+1];
 }
 const read=name=>{if(!args[name])throw new Error('--'+name+' is required');return JSON.parse(fs.readFileSync(args[name],'utf8'));};
 const write=value=>{const text=JSON.stringify(value,null,1)+'\n';if(args.out)fs.writeFileSync(args.out,text);else process.stdout.write(text);};
 if(command==='build')return write(buildDataset(read('rows'),{id:args.id,now:args.now}));
 if(command==='hash')return process.stdout.write(observationsSha256(validateDataset(read('dataset')))+'\n');
 if(command==='run')return write(await runReplay(read('dataset'),{ref:args.ref,code:args.code}));
 if(command==='compare'){
  const next=read('new'),labels=read('labels'),report=compareResults(read('base'),next,labels);
  if(args.e0)report.againstE0=compareResults(read('e0'),next,labels);
  write(report);
  if(report.verdict==='HOLD'||report.againstE0?.verdict==='HOLD')process.exitCode=1;
  return;
 }
 throw new Error('command must be build, hash, run or compare');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=2;});
