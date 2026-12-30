// AIR-1289 (ADR 0326, amended by ADR 0330): one confirmed packet of independent «Лимб» answers. No writer of its own: the answers go through the same confirm
// and execute lists as a single action (diConfirmMany / diExecuteMany / notFilmMany, where a single action is a list of one), so every guard, lease, fence and
// receipt is the single action's. Each item is written whole or not at all. The manifest is immutable; progress is kept beside it, so a repeated run continues
// the unexecuted items and never executes a finished one again.
const PACKET_MAX=50;
// One invocation answers items up to these budgets and reports the rest. Weights are D1 queries per item (batched statements included), above what packets
// measured offline: about 22 for an existing film, 145 for a new one, under 10 for «Не фильм». 7,500 keeps a quarter of the 10,000 queries of one Workers Paid
// invocation free. The time budget keeps one client call short.
const PACKET_QUERY_BUDGET=7500,PACKET_TIME_BUDGET_MS=45000;
const packetCost=item=>item.addFilm?200:item.effect==='not_film'?20:40;
const PACKET_FIELDS=['key','effect','expectedDecisionHash','tmdbId','basis','manualChoice','addFilm'];
const packetRefusal=(refusal,status,extra={})=>Response.json({error:refusal,refusal,...extra},{status});

// The closed shape of the manifest: -> {items} or {reason}. `bound` is the confirm stage, which names the version of every record.
function packetItems(list,bound){
 const keys=new Set(),items=[];
 for(const [index,raw] of list.entries()){
  const bad=reason=>({reason:'item '+index+': '+reason});
  if(!mcpIsObject(raw)||Object.keys(raw).some(name=>!PACKET_FIELDS.includes(name)))return bad('accepts only '+PACKET_FIELDS.join(', '));
  const key=drKey(raw.key),assign=raw.effect==='assign',film=assign||raw.effect==='reject';
  if(!key)return bad('invalid key');
  if(!film&&raw.effect!=='not_film')return bad('effect must be assign, reject or not_film');
  if(keys.has(key))return bad('the key is listed twice');
  keys.add(key);
  if(film&&!(typeof raw.tmdbId==='string'&&/^[1-9][0-9]{0,11}$/.test(raw.tmdbId)))return bad('needs tmdbId');
  if(film&&bound&&!(typeof raw.basis==='string'&&raw.basis.length>0&&raw.basis.length<=200))return bad('needs basis (at most 200 characters)');
  if(!film&&(raw.tmdbId!==undefined||raw.manualChoice!==undefined||raw.addFilm!==undefined))return bad('not_film takes no film');
  if([raw.manualChoice,raw.addFilm].some(flag=>flag!==undefined&&typeof flag!=='boolean')||!assign&&raw.addFilm===true)return bad('invalid flag');
  if(bound&&typeof raw.expectedDecisionHash!=='string')return bad('needs expectedDecisionHash from the preview');
  items.push({key,effect:raw.effect,...(bound?{expectedDecisionHash:raw.expectedDecisionHash}:{}),...(film?{tmdbId:raw.tmdbId,basis:raw.basis}:{}),...(raw.manualChoice===true?{manualChoice:true}:{}),...(raw.addFilm===true?{addFilm:true}:{})});
 }
 return {items};
}

async function packetReady(env){return typeof DiscoveryAuthority!=='undefined'&&(await DiscoveryAuthority.readAuthority(env)).ready;}

// The command check of the single confirm (year, identity and candidate rules), so the preview refuses what the run would refuse.
function packetCommandReason(record,item,film){
 const command=DiscoveryIdentity.identityCommand(record,{effect:item.effect,tmdbId:item.tmdbId,basis:item.basis||'preview',manualChoice:item.manualChoice===true},film);
 return command.ok?null:command.reason;
}

// Read only: what each item would do now. `eligible` false names the reason; such an item belongs outside the confirmed packet.
// One call of the packet reuses the positive schema and gate answers (AIR-688; every batch still asserts its own marker) and each TMDB read.
const packetScope=env=>({...env,gateReuse:env.gateReuse||FilmPersonAuthority.createGateReuse(),tmdbMemo:env.tmdbMemo||new Map()});

// How many movies the preview checks at once (each is one TMDB read).
const PACKET_TMDB_PARALLEL=5;
async function packetPreview(rawEnv,items){
 const env=packetScope(rawEnv);
 if(!await packetReady(env))return {refused:packetRefusal('not_authoritative',409)};
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserveMany(bucket,versions,items.map(item=>item.key),Date.now(),null,env);
 const totals={assign:0,reject:0,not_film:0,addFilm:0,notEligible:0};
 // Set reads for every assign, then the rules item by item.
 const assigned=[...new Set(items.filter(item=>item.effect==='assign').map(item=>item.tmdbId))];
 const removed=typeof addFilmRemovedIds==='function'?await addFilmRemovedIds(env,assigned):new Map();
 const wantedFilms=assigned.filter(id=>!removed.has(id));
 const films=wantedFilms.length?await diCatalogFilms(env,wantedFilms):new Map();
 const judged=items.map(item=>{
  const seen=observed.get(item.key);
  const row={key:item.key,effect:item.effect,title:seen.record?.title??null,expectedDecisionHash:seen.record?.decisionHash??null};
  const out={item,row,record:seen.record,reason:seen.record?null:'not_found',entry:null,adds:false};
  if(out.reason)return out;
  if(item.effect==='not_film'){
   if(seen.record.decision?.status==='verified')out.reason='already_resolved';
   else if(seen.record.decision?.ownerNotFilm)out.reason='already_marked';
   return out;
  }
  const offer=diOfferFor(seen.identity,{manualChoice:item.manualChoice===true});
  if(!offer?.available&&offer?.reason!=='writer_active')out.reason=offer?.reason||'not_eligible';
  row.tmdbId=item.tmdbId;
  if(out.reason||item.effect!=='assign')return out;
  if(removed.has(item.tmdbId))out.reason='film_removed';
  else{
   const film=films.get(item.tmdbId);
   if(film.status==='unavailable')out.reason='catalogue_unread';
   else{
    out.entry=film.film;row.filmInCatalog=!!film.film;
    if(film.film)row.film={title:film.film.title??null,year:film.film.year??null};
    // Without addFilm an absent film is for the command rules: a confirmed id is accepted, any other is `film_absent`.
    else if(item.addFilm)out.adds=true;
   }
  }
  return out;
 });
 // The admission rules are read here (TMDB, no write), so the owner does not approve an adding that would be refused.
 const adding=judged.filter(out=>out.adds);
 // Movies run in parallel, the items of one movie in turn, so each movie is read once (`env.tmdbMemo`).
 // No `Map.groupBy`: CI and `engines` allow Node 20.
 const byMovie=new Map();
 for(const out of adding)byMovie.set(out.item.tmdbId,[...(byMovie.get(out.item.tmdbId)||[]),out]);
 const movies=[...byMovie.values()];
 for(let at=0;at<movies.length;at+=PACKET_TMDB_PARALLEL)await Promise.all(movies.slice(at,at+PACKET_TMDB_PARALLEL).map(async group=>{
  for(const out of group){
   const built=await addFilmEntry(env,{tmdbId:out.item.tmdbId,key:out.item.key,observation:out.record});
   if(built.refused)out.reason=built.refused;else out.entry=built.entry;
  }
 }));
 const rows=judged.map(({item,row,record,reason,entry,adds})=>{
  if(!reason&&item.effect!=='not_film')reason=packetCommandReason(record,item,entry);
  if(!reason&&adds)totals.addFilm++;
  row.eligible=!reason;
  if(reason){row.reason=reason;totals.notEligible++;}else totals[item.effect]++;
  return row;
 });
 return {rows,totals,programmeRunId:observed.get(items[0].key).index.programmeRunId};
}

// Three kinds of refusal. Only one about the record itself is final. A common fence stops the packet. Anything else (an unread source, a lost race, a
// reason not listed here) leaves this item for a later call and the packet goes on.
const PACKET_FINAL=['record_changed','film_absent','film_removed','policy_excluded','tmdb_not_found','tmdb_tv','not_on_decision','already_current','current_verified',
 'identity_ambiguous','ambiguous_needs_stronger','already_resolved','target_absent','not_found','year_conflict','year_unknown','film_year_unknown','identity_inconsistent',
 'conflicting_identity','title_only','invalid_movie_id','invalid_effect','basis_required'];
const PACKET_COMMON=['writer_active','writer_closed','lease_held','lease_unknown','lease_unread','not_authoritative','generation_changed','storage_unavailable','concurrent_run'];

const packetResponse=async response=>({status:response.status,body:await response.json()});
function packetRefused({body,status}){
 const reason=body.reason||body.refusal||body.error||'refused';
 if(body.state==='unknown'||status>=500)return {stop:'unknown_outcome',reason,unknown:true};
 if(PACKET_COMMON.includes(reason)||PACKET_COMMON.includes(body.refusal??body.error))return {stop:reason,reason};
 return PACKET_FINAL.includes(reason)?{outcome:'refused',reason}:{later:reason};
}
const PACKET_UNREAD={stop:'unknown_outcome',reason:'storage_unavailable',unknown:true};
const packetReadback=(stored,key)=>({status:stored.get(key)?.decision?.status??null,decisionHash:stored.get(key)?.decisionHash??null});

// The approved answer of each assign or reject row: the stored one of this item, or a new confirm. Sets `row.done` or `row.requestId` and `row.confirmation`.
async function packetIntents(env,rows,stored,expired){
 // One id per attempt: an approved confirmation that expired unused is left alone and the next id is taken.
 const ids=row=>Array.from({length:10},(_,attempt)=>row.base+'-'+attempt);
 const read=async()=>new Map((await DiscoveryAuthority.readIntents(env,rows.flatMap(ids))).intents.map(intent=>[intent.idempotencyKey,intent]));
 let known=await read(),held=false;
 // A run that died between `running` and its batch wrote nothing. Under the lease such intents go back to `approved` and are settled like the rest.
 const dead=[...known.values()].filter(intent=>intent.state==='running'&&!intent.receipt).map(intent=>intent.idempotencyKey);
 if(dead.length){
  const lease=await acquireOwnerDiscoveryLease(env);
  if(!lease)held=true;
  else{
   try{await DiscoveryAuthority.releaseRunningIntents(env,dead,lease);}
   finally{try{await releaseDiscoveryLease(env,lease);}catch{/* the lease lapses by itself */}}
   known=await read();
  }
 }
 const fresh=[];
 for(const row of rows){
  const {item}=row;
  let requestId,earlier=null;
  for(requestId of ids(row)){
   earlier=known.get(requestId)??null;
   if(!earlier||earlier.receipt||earlier.state==='running'||Date.parse(earlier.issued.expiresAt)>Date.now())break;
  }
  // The id is this item's only when the stored answer is this item's: nothing else is ever executed or reported under it.
  if(earlier&&!(earlier.observationKey===item.key&&earlier.command?.effect===item.effect&&String(earlier.command.tmdbId)===item.tmdbId&&(!earlier.command.addFilm||item.addFilm===true)))row.done={outcome:'refused',reason:'request_id_conflict'};
  // Its holder may still write it, or the release did not take: nothing is said about it yet.
  else if(earlier&&!earlier.receipt&&earlier.state==='running')row.done=held?{stop:'lease_held',reason:'lease_held'}:{stop:'unknown_outcome',reason:'in_progress',unknown:true,requestId};
  // After the packet expired a begun item is only settled: its receipt is replayed. Without one nothing was written and nothing is executed.
  else if(expired&&!earlier?.receipt)row.done={expired:true};
  else if(earlier)Object.assign(row,{requestId,confirmation:earlier.issued??null});
  else if(stored.get(item.key)?.decisionHash!==item.expectedDecisionHash)row.done={outcome:'refused',reason:'record_changed'};
  else fresh.push(Object.assign(row,{requestId}));
 }
 if(!fresh.length)return;
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserveMany(bucket,versions,fresh.map(row=>row.item.key),Date.now(),null,env);
 const issued=await diConfirmMany(env,fresh.map(({item,requestId})=>{
  const observation=observed.get(item.key);
  return {body:{key:item.key,pin:observation.pin,effect:item.effect,tmdbId:item.tmdbId,basis:item.basis,manualChoice:item.manualChoice===true,idempotencyKey:requestId,accepted:true},manual:item.manualChoice===true,add:item.addFilm===true,observation};
 }));
 for(const [index,row] of fresh.entries()){
  if(!(issued[index] instanceof Response)){row.done=PACKET_UNREAD;continue;}
  const answer=await packetResponse(issued[index]);
  if(answer.body.confirmation)row.confirmation=answer.body.confirmation;else row.done=packetRefused(answer);
 }
}

// Answers the rows of one group and sets `row.done` on each: {outcome, ...} for a finished item, {stop, reason, unknown?} when the packet must not go on,
// {expired} for one that was not written and no longer may be, or {later}. A `begun` row was being written by an earlier call that recorded no result: it
// is settled from stored proof, never retried blindly. `beforeWrite` is asked before every write batch and marks the rows of that batch as begun.
async function packetGroup(env,rows,expired,beforeWrite){
 const keys=rows.map(row=>row.item.key);
 const stored=await DiscoveryAuthority.readActiveDecisions(env,keys);
 const open=[],marks=[];
 for(const row of rows.filter(row=>row.item.effect==='not_film')){
  const {item}=row,current=stored.get(item.key);
  if(current?.decision?.ownerNotFilm&&current.decision.status!=='verified')row.done={outcome:'already_applied',readback:packetReadback(stored,item.key)};
  else open.push(row);
 }
 // The mark has no receipt: the decision history proves whether a begun one was written (and since taken back).
 const proven=await DiscoveryAuthority.readOwnerMarkProofs(env,open.filter(row=>row.begun).map(row=>row.item));
 for(const row of open){
  const {item}=row;
  if(proven.has(item.key))row.done={outcome:'unknown',reason:'outcome_unproven',readback:packetReadback(stored,item.key)};
  else if(expired)row.done={expired:true};
  else if(stored.get(item.key)?.decisionHash!==item.expectedDecisionHash)row.done={outcome:'refused',reason:'record_changed'};
  else marks.push(row);
 }
 // Reported as soon as they are written, so a later failure of the group does not lose them.
 const finish=async applied=>{
  if(!applied.length)return;
  const after=await DiscoveryAuthority.readActiveDecisions(env,applied.map(row=>row.item.key));
  for(const row of applied)row.done={outcome:'applied',...(row.requestId?{requestId:row.requestId}:{}),...(row.filmAdded?{filmAdded:true}:{}),readback:packetReadback(after,row.item.key)};
 };
 if(marks.length){
  const answers=await notFilmMany(env,marks.map(({item})=>({key:item.key,notFilm:true,expectedDecisionHash:item.expectedDecisionHash})),{beforeWrite});
  const applied=[];
  for(const [index,row] of marks.entries()){
   if(!(answers[index] instanceof Response)){row.done=PACKET_UNREAD;continue;}
   const answer=await packetResponse(answers[index]);
   if(answer.status===200)applied.push(row);else row.done=packetRefused(answer);
  }
  await finish(applied);
 }
 const films=rows.filter(row=>row.item.effect!=='not_film');
 if(films.length)await packetIntents(env,films,stored,expired);
 const ready=films.filter(row=>!row.done);
 if(!ready.length)return;
 const answers=await diExecuteMany(env,ready.map(row=>row.confirmation),{beforeWrite});
 const applied=[];
 for(const [index,row] of ready.entries()){
  if(!(answers[index] instanceof Response)){row.done=PACKET_UNREAD;continue;}
  const answer=await packetResponse(answers[index]);
  if(answer.body.state!=='applied')row.done=packetRefused(answer);
  else{row.filmAdded=!!answer.body.receipt?.filmAdded;applied.push(row);}
 }
 await finish(applied);
}

// A group is answered whole once it is taken: the budgets are asked before it, never between the admission of its films and their answers. New films are slow
// (a TMDB read and an admission each, about 80 sequential round trips), so a group takes at most as many of them as the time left is expected to hold.
const PACKET_ADD_GROUP=5,PACKET_ADD_MS=4000;

const packetProgressKey=key=>MCP_ADMIN_PREFIX+key+'.progress.json';
// A run holds the packet this long after its last save; a dead one frees it by itself.
const PACKET_RUN_HOLD_MS=120000;
async function packetProgress(env,key){
 const object=await env.BUCKET.get(packetProgressKey(key));
 if(!object)return {results:{},heldUntil:0,etag:null};
 const {results,heldUntil}=await object.json();
 return {results,heldUntil,etag:object.etag};
}
function packetReport(items,results,stopped,later={}){
 const rows=items.map((item,index)=>{const {started,...done}=results[index]??{outcome:'not_executed',...(later[index]?{reason:later[index]}:{})};return {key:item.key,effect:item.effect,...(item.tmdbId?{tmdbId:item.tmdbId}:{}),...done};});
 const count=match=>rows.filter(match).length,remaining=items.filter((item,index)=>!results[index]||results[index].started).length;
 return {state:remaining?'partial':'finished',stopped,
  totals:{items:rows.length,applied:count(row=>row.outcome==='applied'),alreadyApplied:count(row=>row.outcome==='already_applied'),refused:count(row=>row.outcome==='refused'),unknown:count(row=>row.outcome==='unknown'),
   filmsAdded:count(row=>row.filmAdded),markedNotFilm:count(row=>row.effect==='not_film'&&row.outcome==='applied'),remaining},
  ...(remaining?{next:'Call admin_execute step "run" again with the same confirmation.'}:{}),items:rows};
}

async function packetRun(confirmation,rawEnv,stored){
 return CallBudget.withOneWake(packetScope(rawEnv),env=>packetWrite(confirmation,env,stored));
}

async function packetWrite(confirmation,env,stored){
 const {items}=packetItems(stored.args.items,true);
 const key=confirmation.idempotencyKey;
 if(!await packetReady(env))return packetRefusal('not_authoritative',409);
 let {results,heldUntil,etag}=await packetProgress(env,key);
 const started=Date.now(),timeBudget=env.DISCOVERY_PACKET_TIME_BUDGET_MS??PACKET_TIME_BUDGET_MS,queryBudget=env.DISCOVERY_PACKET_QUERY_BUDGET??PACKET_QUERY_BUDGET;
 if(heldUntil>started)return Response.json(packetReport(items,results,'concurrent_run'));
 const save=async(next,hold=Date.now()+PACKET_RUN_HOLD_MS)=>{
  const saved=await env.BUCKET.put(packetProgressKey(key),JSON.stringify({results:next,heldUntil:hold}),{httpMetadata:{contentType:'application/json'},onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}});
  if(saved===null)return false;
  etag=saved.etag;results=next;return true;
 };
 const expired=!(started<=Date.parse(confirmation.expiresAt)),base=key.slice(0,40)+'-'+(await adminDigest(key+JSON.stringify(items))).replace(/[^A-Za-z0-9]/g,'').slice(0,24);
 const budget=CallBudget.callBudget({queries:queryBudget,ms:timeBudget,started});
 const later={},queue=[...items.entries()].filter(([index])=>!results[index]||results[index].started);
 let stopped=null,at=0,lapsed=false;
 while(!stopped&&at<queue.length){
  const rows=[];let adds=0;
  const addRoom=Math.max(1,Math.min(PACKET_ADD_GROUP,Math.floor((timeBudget-(Date.now()-started))/PACKET_ADD_MS)));
  for(;at<queue.length;at++){
   const [index,item]=queue[at],before=results[index];
   // An expired packet takes up only the begun items; one of them may follow an item that never began.
   if(expired&&!before){lapsed=true;continue;}
   if(item.addFilm===true&&adds>=addRoom)break;
   if(!budget.take(packetCost(item))){stopped='call_budget';break;}
   if(item.addFilm===true)adds++;
   rows.push({index,item,before,begun:!!before,base:base+'-'+String(index).padStart(2,'0')});
  }
  if(!rows.length)break;
  const otherRun=async()=>(await DiscoveryAuthority.readGateSnapshot(env)).programmeRunId!==stored.state?.programmeRunId;
  try{if(await otherRun()){stopped='generation_changed';break;}}catch{stopped='unknown_outcome';break;}
  // Takes the hold of the packet for this group.
  if(!await save(results)){stopped='concurrent_run';break;}
  const byKey=new Map(rows.map(row=>[row.item.key,row])),marked=new Set();
  let halted=null;
  // Before every write batch: another programme run stops the packet (ADR 0326), and the rows of this batch are marked before a writer is reached, so a lost
  // reply or a dead run is then never taken for «not started».
  const beforeWrite=async keys=>{
   if(halted)return halted;
   try{
    if(await otherRun())return halted='generation_changed';
    const fresh=keys.map(k=>byKey.get(k)).filter(row=>!marked.has(row.index));
    if(fresh.length&&!await save({...results,...Object.fromEntries(fresh.map(row=>[row.index,row.before??{outcome:'unknown',started:true}]))}))return halted='concurrent_run';
    for(const row of fresh)marked.add(row.index);
    return null;
   }catch{return halted='storage_unavailable';}
  };
  try{await packetGroup(env,rows,expired,beforeWrite);}catch{for(const row of rows)row.done??=PACKET_UNREAD;}
  const next={...results};
  for(const {index,before,done,requestId} of rows){
   if(done.outcome)next[index]=done;
   else if(done.expired){delete next[index];later[index]='confirmation_expired';lapsed=true;}
   // An unknown outcome of a begun item is reported as such and stops this call; the next one settles it from stored proof.
   else if(done.unknown&&(before||marked.has(index)))next[index]={outcome:'unknown',reason:done.reason,...(done.requestId?{requestId:done.requestId}:{}),...(before?{}:{started:true})};
   // Nothing was written by this call: the item is as it was before it.
   else{if(before)next[index]=before;else delete next[index];if(done.later||done.unknown)later[index]=done.later??done.reason;}
  }
  const halt=rows.find(row=>row.done.stop);
  if(!await save(next))stopped='concurrent_run';
  else if(halt)stopped=halt.done.stop;
  else if(halted)stopped=halted;
 }
 if(lapsed)stopped??='confirmation_expired';
 if(etag&&stopped!=='concurrent_run')await save(results,0);
 return Response.json(packetReport(items,results,stopped,later));
}

mcpAdminAction({
 name:'discovery_answer_packet',
 summary:'up to 50 independent «Лимб» answers under one confirmation. items is a list of {key, effect assign|reject|not_film, tmdbId and basis for assign or reject, manualChoice, addFilm (only when the movie is not in the catalogue)}; confirm repeats the preview items that are eligible, each with its expectedDecisionHash and basis. One run answers as many items as fit and reports the rest: repeat run with the same confirmation until state is finished. Each item has its own outcome; nothing outside the list is executed',
 properties:{items:{type:'array',minItems:1,maxItems:PACKET_MAX,items:{type:'object'}}},
 preview:{required:['items'],async read({items},env){
  const parsed=packetItems(items,false);
  if(parsed.reason)return packetRefusal('invalid_request',400,{reason:parsed.reason});
  const seen=await packetPreview(env,parsed.items);
  return seen.refused??Response.json({items:seen.rows,totals:seen.totals,programmeRunId:seen.programmeRunId});
 }},
 confirm:{required:['items']},
 capability:{id:'discovery_answer_packet',version:1,subjectKinds:['observation'],healthActionCode:'discovery_answer_packet',budget:{maxRecords:1,maxWritesPerRecord:10},confirmTtlMs:3600000,
  compensation:{kind:'manual',guidance:'Revoke an applied identity answer with discovery_identity_revoke, take «Не фильм» back with discovery_not_film, remove an added film with discovery_added_film_remove.'}},
 async observe({items},env){
  const parsed=packetItems(items,true);
  if(parsed.reason)return packetRefusal('invalid_request',400,{reason:parsed.reason});
  const seen=await packetPreview(env,parsed.items);
  if(seen.refused)return seen.refused;
  const blocked=seen.rows.map((row,index)=>row.eligible&&row.expectedDecisionHash===parsed.items[index].expectedDecisionHash?null:{key:row.key,reason:row.eligible?'record_changed':row.reason}).filter(Boolean);
  if(blocked.length)return packetRefusal('not_eligible',409,{items:blocked});
  const digest=await adminDigest(JSON.stringify(parsed.items));
  return {pin:digest,subject:{kind:'observation',id:'packet'},records:[{id:'packet',version:digest}],state:{programmeRunId:seen.programmeRunId},details:{totals:seen.totals,items:seen.rows}};
 },
 applied:async(stored,env)=>Object.keys((await packetProgress(env,stored.confirmation.idempotencyKey)).results).length>0,
 done:()=>false,
 run:packetRun,
 readback:async confirmation=>Response.json({packet:confirmation.idempotencyKey}),
});
