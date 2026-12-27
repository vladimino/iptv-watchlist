// EPG title resolution is independent of the usage-limited prediction runner.
const DISCOVERY_LEASE_KEY='epg/resolver-lease.json';
const DISCOVERY_CONTINUATION_URL='https://iptv.internal/discovery/continue';
function filmIsHot(film,now=Date.now()){
 const from=now-72*3600000,to=now+24*3600000;
 if(Array.isArray(film.shows))return film.shows.some(show=>Number(show.start)>=from&&Number(show.start)<to);
 // A cache written before shows were stored can still use its last observed airing.
 return Number.isFinite(film.epgLastAiring)&&film.epgLastAiring>=from&&film.epgLastAiring<to;
}
function candidateIsHot(candidate,now=Date.now()){return Array.isArray(candidate.shows)?filmIsHot({shows:candidate.shows},now):filmIsHot({epgLastAiring:candidate.lastAiring},now);}
const DISCOVERY_ATTEMPT_LIMIT=5;
// The paged (D1) chunk. The wall budget sits inside the shortest known MCP client timeout (about 60 s) and covers the
// final status write and continuation checkpoint, which keep PAGED_COMMIT_RESERVE_MS of it; candidates, TMDB requests
// and the ledger walk all stop before that reserve. The renew margin is half of the 90 s lease TTL, so a lease is
// renewed while it still has at least that long to live. A single D1 query or TMDB request cannot be pre-empted:
// the budget is checked between awaited steps, and a request's own timeout is cut to the time left.
// AIR-682 (owner decision, 25 Nov 2026): 40 s remains the default (the synchronous-caller bound of AIR-352); the autonomous Workflow passes its own `chunkBudgetMs` (DISCOVERY_WORKFLOW_CHUNK_BUDGET_MS, 300 s) through advanceDiscovery.
const PAGED_CHUNK_BUDGET_MS=40000;
const PAGED_COMMIT_RESERVE_MS=8000;
const PAGED_MIN_REQUEST_MS=2000;
const PAGED_BUDGET_BACKOFF_MS=300000;
const PAGED_TMDB_CALLS=16;
// AIR-503 (owner decision, 20 Nov 2026): at most this many legacy alias decisions of a page are revalidated BEFORE the candidates that have no decision (one TMDB detail call each), so they get their calls and their time slice under any candidate pressure.
const PAGED_LEGACY_REVALIDATION_KEYS=4;
// A full lap of the legacy cohort that found nothing to revalidate rests this long before the next lap (a lap is a few small keyset reads).
const PAGED_LEGACY_RELAP_MS=15*60*1000;
// Owner decision, 21 Nov 2026: while a lap of the legacy cohort is unfinished the Discovery run stays `partial` (the Workflow continues), bounded by the lap itself and by this many
// sweep chunks per programme run. Reaching the cap lets the run complete and is reported (`capReached`), never silently.
const PAGED_LEGACY_SWEEP_CHUNKS=40;
const PAGED_WALK_CONCURRENCY=4;
// The cheap pass writes at most this many decisions and Film touches per chunk; the rest waits for the next one.
const PAGED_CHEAP_GROUP=4;
// The last stretch before the budget ends belongs to the final lease renewal, the status write and the checkpoint.
const PAGED_CHECKPOINT_RESERVE_MS=5000;
// Write batches after the last stored candidate: the preview (renewal and write), the final renewal, the status and the checkpoint.
// The pre-TMDB fairness fence is *work*, not one of these: counting it here multiplied a slow cheap/replay batch
// across every remaining write and starved candidate TMDB (AIR-492, 16 Nov 2026 production).
const PAGED_FINAL_WRITES=6;
// Kept as documentation of the one pre-TMDB fence write; persistLimit does not multiply it.
const PAGED_DEFER_WRITES=1;
// What a D1 write batch is assumed to cost until the chunk has measured one.
const PAGED_DEFAULT_WRITE_MS=500;
const PAGED_CHEAP_DECISIONS=40;
const PAGED_CHEAP_FILMS=38;
// AIR-523. The batched replay of the current generation's assigned rows runs FIRST in the chunk and owns this share of its budget (the availability binder shares the slice), so the ledger count and
// the TMDB candidates can no longer starve it, and it can no longer starve them: the rest of the chunk is theirs.
// AIR-1005: a share, not a constant. It was 10 s of a 40 s chunk; AIR-682 gave the Workflow chunk 300 s and the 10 s stayed, so on a slow D1 no page fitted and every chunk read the same page and threw it away.
// The same quarter is 10 s for the synchronous 40 s caller and 75 s for the Workflow.
const PAGED_REPLAY_SHARE=0.25;
// The work bound beside the time bound: at most this many pages of the replay, and of the binder, per chunk. On a fast D1 the 75 s slice alone would run a whole lap (95 pages, about 22 700 prepared statements) in
// one chunk, past the 6 000 at which a Workflow instance rolls over (it is checked only between chunks, ADR 0094) and past the 1 000 D1 queries of one invocation. Twelve pages are about 2 900 statements and 190
// queries, and twelve chunks of twelve pages cover 144 pages, half as many again as the lap of Dec 2026.
const PAGED_REPLAY_PAGES=12;
// A completed lap of the replay rests this long for the same run. The verified observations that remain unassigned after a lap are the ones that cannot be
// assigned now (evidence drift, a Film with no record, a slot held by another Film); scanning them in every chunk took the time the TMDB candidates need.
// A new decision is assigned when it is written; the next lap picks up an observation that became assignable later.
const PAGED_REPLAY_RELAP_MS=30*60*1000;
const DISCOVERY_LEASE_RENEW_MARGIN_MS=45000;
// AIR-535: the completion receipt of the EPG run `runId`, with the contract of `epgPublicationState`: the sync record names this run, is complete, and carries `completedAt`
// (or, for a legacy record without the field, `updatedAt` when it has no error). Anything else is no receipt.
function epgCompletionOf(sync,runId){
 if(!sync||typeof sync!=='object'||!runId||sync.runId!==runId||sync.stage!=='complete')return null;
 const receipt=Object.prototype.hasOwnProperty.call(sync,'completedAt')?sync.completedAt:(sync.error?null:sync.updatedAt);
 const ms=typeof receipt==='string'?Date.parse(receipt):NaN;
 return Number.isFinite(ms)?{at:new Date(ms).toISOString(),recovered:!!sync.error}:null;
}
const budgetExhaustedError=()=>Object.assign(new Error('chunk wall budget exhausted'),{name:'BudgetExhaustedError'});
// Fairness fence written *before* TMDB so a request that overruns persistLimit still rotates HOL.
// Not checked/verified, not dropped, and does not pause the series while other keys are eligible.
function budgetDeferDecision(previous,candidate,now){
 const evidenceKey=candidateEvidence(candidate);
 const base=previous&&typeof previous==='object'&&!Array.isArray(previous)?{...previous}:{};
 return {...base,...ownerMarkerCarry(previous),evidenceKey,lastAttemptAt:new Date(now).toISOString(),retryAt:new Date(now+PAGED_BUDGET_BACKOFF_MS).toISOString(),deferReason:'wall_budget'};
}
function candidateEvidence(candidate){const shows=[...(candidate.shows||[])].map(show=>`${show.channelId||''}:${show.start}`).sort(),durations=[...(candidate.durations||[])].filter(Number.isFinite).sort((a,b)=>a-b);return [candidate.normalizedTitle||'',candidate.year||'',durations.join(','),shows.join(',')].join('|');}
function candidateActivity(candidate,now=Date.now()){
 const from=now-72*3600000,to=now+24*3600000,shows=Array.isArray(candidate.shows)?candidate.shows:null,inWindow=!!shows?.some(show=>Number(show.start)>=from&&Number(show.start)<to);
 if(candidate.seenInLatestSnapshot===true)return inWindow?'current':'historical';
 if(candidate.seenInLatestSnapshot==null&&inWindow)return 'current';
 const last=Number(candidate.lastSeenAt??candidate.lastAiring);
 return Number.isFinite(last)&&last<from?'expired':'historical';
}
// ADR 0316: a terminal hold stored before the gate read the EPG description (same evidence, no policy reason, accepted score, no `gateRevision`) is looked
// at once more when the observation has a long description and a year. A fenced `retryAt` still holds it. The look can only verify it: any other answer keeps
// the stored hold and stamps the revision. The SQL selection of the paged resolver repeats this rule (discovery-authority.js).
const DESCRIPTION_GATE_REVISION=2,DESCRIPTION_RECHECK_MIN_CHARS=150;
function longDescription(candidate){return candidate.longDescription===true||typeof candidate.description==='string'&&candidate.description.length>=DESCRIPTION_RECHECK_MIN_CHARS;}
function descriptionRecheck(candidate,decision){
 return decision?.status==='needs_verification'&&!!decision.terminalReason&&!decision.reason&&decision.scoring?.status==='accepted'&&decision.gateRevision==null&&!!candidate.year&&longDescription(candidate)
  &&(!decision.evidenceKey||decision.evidenceKey===candidateEvidence(candidate))&&!ownerRejected(decision,decision.scoring.acceptedTmdbId);
}
// The held decision as it was, marked as looked at. `fenced` is what is stored now: the pre-TMDB fence of this chunk is undone.
function descriptionRecheckKept(held){return {...held,gateRevision:DESCRIPTION_GATE_REVISION};}
// A TMDB answer that will not change by asking again. 401, 403, 429, 5xx, timeouts and storage errors stay retryable.
function finalTmdbError(error){return /^TMDB HTTP (400|404|410|422)$/.test(error?.message||'');}
// ADR 0316: every film TMDB shows under this title, whatever its year. Null when one page does not hold them all: then nothing is proven.
async function descriptionNamesakes(query,candidate){
 const language=/[іїєґ]/i.test(candidate.title)?'uk-UA':'ru-RU';
 const search=await query('search/movie?'+new URLSearchParams({query:candidate.title,language,include_adult:'false'}));
 if(!Array.isArray(search?.results)||Number(search.total_pages)>1)return null;
 return search.results.filter(movie=>[movie.title,movie.original_title].some(title=>norm(title)===candidate.normalizedTitle)).map(searchHitCandidate);
}
// The gate, with the namesake search run only when it is the one thing missing.
async function describedGate(query,candidate,gateWith){
 const gate=gateWith({});
 if(!gate.namesakeSearch)return {gate,namesakes:null};
 const namesakes=await descriptionNamesakes(query,candidate);
 return {gate:namesakes?gateWith({namesakes}):gate,namesakes};
}
function resolutionActionability(candidate,decision,now=Date.now()){
 if(candidateActivity(candidate,now)!=='current'||screenedNonfilmReason(candidate,decision))return false;
 // A stored exclusion that the current screening rules no longer reproduce is re-checked in the normal cycle.
 if(decision?.status==='excluded_nonfilm')return true;
 if(!decision||decision.status!=='verified'){
  if(!decision)return true;
  if(descriptionRecheck(candidate,decision))return !(decision.retryAt&&Date.parse(decision.retryAt)>now&&decision.deferReason!=='wall_budget');
  const same=!decision.evidenceKey||decision.evidenceKey===candidateEvidence(candidate);
  if(decision.terminalReason&&same)return false;
  if(decision.retryAt&&Date.parse(decision.retryAt)>now&&same&&decision.deferReason!=='wall_budget')return false;
  return true;
 }
 return false;
}
function discoveryReady(candidate,decision,now){return resolutionActionability(candidate,decision,now);}
// An owner rejection or assignment stays on the decision when a later chunk rewrites the uncertain fields. Scoring is
// not carried: the next attempt scores again. A rejected accepted id is searched again so a different id can be
// evaluated, and that rejected id is not fetched as movie detail. The rejection does not apply to any other observation.
function ownerMarkerCarry(previous){
 if(!previous||typeof previous!=='object')return {};
 const carried={};
 if(previous.ownerIsFilm&&typeof previous.ownerIsFilm==='object')carried.ownerIsFilm=previous.ownerIsFilm;
 if(previous.ownerNotFilm&&typeof previous.ownerNotFilm==='object')carried.ownerNotFilm=previous.ownerNotFilm;
 if(previous.ownerIdentity&&typeof previous.ownerIdentity==='object')carried.ownerIdentity=previous.ownerIdentity;
 if(Array.isArray(previous.rejectedTmdbIds)&&previous.rejectedTmdbIds.length)carried.rejectedTmdbIds=previous.rejectedTmdbIds.slice(0,8);
 // ADR 0178: the fence of a revoked owner assign survives every later decision of this observation. Only an owner assign of the same id removes it.
 if(previous.revokedOwnerAssign&&typeof previous.revokedOwnerAssign==='object'&&!Array.isArray(previous.revokedOwnerAssign))carried.revokedOwnerAssign=previous.revokedOwnerAssign;
 return carried;
}
// ADR 0178 (A1): the fence of a revoked owner assign survives every ordinary transition of its observation, including the
// screening and alias transitions that rebuild a decision. Only an owner assign of the same id removes it.
// ADR 0301: the owner's «Это фильм» survives the same transitions.
function fenceCarry(previous){
 return {...(previous?.ownerIsFilm&&typeof previous.ownerIsFilm==='object'?{ownerIsFilm:previous.ownerIsFilm}:{}),
  ...(previous?.ownerNotFilm&&typeof previous.ownerNotFilm==='object'?{ownerNotFilm:previous.ownerNotFilm}:{}),
  ...(previous&&previous.revokedOwnerAssign&&typeof previous.revokedOwnerAssign==='object'&&!Array.isArray(previous.revokedOwnerAssign)?{revokedOwnerAssign:previous.revokedOwnerAssign}:{})};
}
function ownerRejected(decision,tmdbId){
 if(tmdbId==null||tmdbId==='')return false;
 const id=String(tmdbId);
 if(decision?.revokedOwnerAssign&&String(decision.revokedOwnerAssign.tmdbId)===id)return true;
 return Array.isArray(decision?.rejectedTmdbIds)&&decision.rejectedTmdbIds.map(String).includes(id);
}
function recordUncertain(decisions,candidate,status,now=Date.now(),reason=null){
 const evidenceKey=candidateEvidence(candidate),previous=decisions[candidate.key],same=previous?.evidenceKey===evidenceKey,attempts=same?(previous.attempts||0)+1:1,terminal=attempts>=DISCOVERY_ATTEMPT_LIMIT;
 const carried=ownerMarkerCarry(previous);
 decisions[candidate.key]={status,attempts,evidenceKey,lastAttemptAt:new Date(now).toISOString(),checkedAt:new Date(now).toISOString(),retryAt:terminal?null:new Date(now+Math.min(7,2**(attempts-1))*86400000).toISOString(),terminalReason:terminal?'repeated_uncertain_match':null,...(reason?{reason}:{}),...carried,...(Object.keys(carried).length&&previous.scoring&&typeof previous.scoring==='object'?{scoring:previous.scoring}:{})};
}
function emptyDiscoveryCounts(){return {ledgerTotal:0,currentUnresolved:0,readyNow:0,retryBackoff:0,historicalUnresolved:0,ambiguous:0,terminalNoMatch:0,rejectedNonfilm:0,expiredInactive:0};}
function countDiscoveryItem(counts,candidate,decision,now){
 counts.ledgerTotal++;
 const activity=candidateActivity(candidate,now);
 if(screenedNonfilmReason(candidate,decision)){counts.rejectedNonfilm++;return;}
 if(decision?.status==='verified')return;
 if(activity==='expired'){counts.expiredInactive++;return;}
 if(activity!=='current'){counts.historicalUnresolved++;return;}
 if(decision?.terminalReason&&(!decision.evidenceKey||decision.evidenceKey===candidateEvidence(candidate))){counts.terminalNoMatch++;return;}
 counts.currentUnresolved++;
 if(decision?.status==='ambiguous')counts.ambiguous++;
 else if(decision?.retryAt&&Date.parse(decision.retryAt)>now)counts.retryBackoff++;
 else counts.readyNow++;
}
function discoveryCounts(items,decisions,now=Date.now()){
 const counts=emptyDiscoveryCounts();
 for(const candidate of items)countDiscoveryItem(counts,candidate,decisions?.[candidate.key],now);
 return counts;
}
// AIR-220 / ADR 0034: counts of a bounded ledger. Per-activity counters cover the active ledger; `ledgerTotal` adds the archived
// keys that are not in it (`uniqueArchivedItems`, computed by the writer), so a leftover archive copy is never counted twice.
// The `archive` block comes from the active ledger's own field: status never reads archive segments.
function ledgerCounts(source,decisions,now=Date.now()){return ledgerCountsFrom(source,discoveryCounts(source?.items||[],decisions,now));}
function ledgerCountsFrom(source,counts){
 const archive=source?.archive;
 if(!source?.ledgerMode)return counts;
 if(archive?.source==='d1')return d1LedgerCounts(source,counts);
 const unique=Number.isInteger(archive?.uniqueArchivedItems)?archive.uniqueArchivedItems:0;
 return {...counts,ledgerTotal:counts.ledgerTotal+unique,archive:{ledgerMode:source.ledgerMode,activeItems:counts.ledgerTotal,uniqueArchivedItems:unique,manifestId:archive?.manifestId??null,segments:archive?.segments??0,items:archive?.items??0,bytes:archive?.bytes??0}};
}
// AIR-427. Under D1 authority the active ledger is D1 rows, and neither the mode of the published generation nor the size of the R2
// archive is in D1. They are reported only as far as they are proven from that generation's own document (`ledger`, see
// provenGenerationLedger): `ledgerMode` is its recorded mode or `unknown`; the archive figures are its recorded figures or null. A null
// is "not known", never zero. `d1` is what D1 itself holds and is named as such. `ledgerTotal` stays the active count plus the archive
// keys that are proven; `ledgerTotalScope` says which of the two it is.
function d1LedgerCounts(source,counts){
 const proven=source.ledger||{ledgerMode:'unknown',reason:'not_read'},known=proven.ledgerMode!=='unknown',recorded=known?proven.archive:null;
 const unique=recorded&&Number.isInteger(recorded.uniqueArchivedItems)?recorded.uniqueArchivedItems:known&&!recorded?0:null;
 const block={ledgerMode:proven.ledgerMode,...(known&&proven.drain?{drain:proven.drain}:{}),ledgerModeSource:known?'generation_document':'unavailable',...(known?{}:{ledgerModeReason:proven.reason||'unknown'}),activeItems:counts.ledgerTotal,activeSource:'d1',uniqueArchivedItems:unique,manifestId:recorded?.manifestId??null,segments:recorded?recorded.segments:known?0:null,items:recorded?recorded.items:known?0:null,bytes:recorded?recorded.bytes:known?0:null,archiveSource:!known?'unavailable':recorded?'r2_generation_document':'none',d1:source.archive.d1};
 return {...counts,ledgerTotal:counts.ledgerTotal+(unique??0),ledgerTotalScope:unique===null?'active_only':'active_and_archive',archive:block};
}
// The ledger mode and archive header of one published generation, proven from its own R2 document. The document is
// `{meta,"items":[...],"ledgerMode":"…","archive":{…}}` (a `full` ledger ends at `]}`), and the completed seal of that generation
// recorded the byte offset just past the last item, so the header is one short range read there; `uniqueArchivedItems` closes the
// document and is one short read of its end. Reads only, bounded, never a scan. Anything that does not line up exactly (no seal
// record, another generation, an unfinished seal, a changed or missing document, unexpected bytes, a read error) is `unknown` with a
// reason: the feature flag is never used as evidence, because it says what the next commit will do, not what this generation is.
const LEDGER_HEADER_BYTES=512,LEDGER_TAIL_BYTES=96;
const LEDGER_HEADER_PATTERN=/^\],"ledgerMode":"(bounded|frozen)"(?:,"drain":\{"backlog":(\d{1,9}),"cap":(\d{1,9})\})?,"archive":(null\}$|\{"version":"v1","manifestId":"([A-Za-z0-9_-]{1,100})","segments":(\d{1,9}),"items":(\d{1,12}),"bytes":(\d{1,15}),"alsoArchived":\[)/;
function ledgerProofExpired(options){
 if(Number.isFinite(options?.deadline)&&Date.now()>=options.deadline){const error=new Error('footer_source_timeout');error.code='footer_source_timeout';throw error;}
}
async function provenGenerationLedger(env,programmeRunId,options={}){
 const unknown=reason=>({ledgerMode:'unknown',reason});
 try{
  if(typeof programmeRunId!=='string'||!programmeRunId)return unknown('no_published_generation');
  if(typeof DiscoveryAuthority==='undefined'||typeof DiscoveryAuthority.sealSource!=='function')return unknown('seal_record_unavailable');
  ledgerProofExpired(options);
  const seal=await DiscoveryAuthority.sealSource(env,options);
  if(!seal||!seal.sourceKey)return unknown('seal_record_unavailable');
  if(seal.programmeRunId!==programmeRunId||seal.sourceKey!=='epg/generations/'+programmeRunId+'/discovery-latest.json')return unknown('seal_of_another_generation');
  if(seal.phase!=='done'||seal.cursorItems!==seal.itemTotal||!Number.isSafeInteger(seal.cursorBytes)||seal.cursorBytes<1)return unknown('seal_not_complete');
  ledgerProofExpired(options);
  const head=await env.BUCKET.get(seal.sourceKey,{range:{offset:seal.cursorBytes-1,length:LEDGER_HEADER_BYTES}});
  if(!head)return unknown('generation_document_missing');
  if(!seal.sourceEtag||head.etag!==seal.sourceEtag)return unknown('generation_document_changed');
  const text=(await head.text()).slice(0,LEDGER_HEADER_BYTES);
  if(text===']}')return {ledgerMode:'full',archive:null};
  const match=LEDGER_HEADER_PATTERN.exec(text);
  if(!match)return unknown('generation_document_unreadable');
  // AIR-429: a bounded generation that still holds backlog says so (`drain`); it is bounded, and its active ledger is the scan plus that backlog.
  const drain=match[2]===undefined?null:{backlog:Number(match[2]),cap:Number(match[3])};
  if(drain&&(match[1]!=='bounded'||drain.backlog<1))return unknown('generation_document_unreadable');
  if(match[4].startsWith('null'))return {ledgerMode:match[1],...(drain?{drain}:{}),archive:null};
  const size=Number(head.size);
  if(!Number.isSafeInteger(size)||size<=seal.cursorBytes)return unknown('generation_document_unreadable');
  const tailAt=Math.max(seal.cursorBytes,size-LEDGER_TAIL_BYTES);
  ledgerProofExpired(options);
  const tail=await env.BUCKET.get(seal.sourceKey,{range:{offset:tailAt,length:size-tailAt}});
  if(!tail||tail.etag!==seal.sourceEtag)return unknown('generation_document_changed');
  const closing=/"uniqueArchivedItems":(\d{1,12})\}\}$/.exec((await tail.text()).slice(-LEDGER_TAIL_BYTES));
  if(!closing)return unknown('generation_document_unreadable');
  const items=Number(match[7]),unique=Number(closing[1]);
  if(unique>items)return unknown('generation_document_unreadable');
  return {ledgerMode:match[1],...(drain?{drain}:{}),archive:{manifestId:match[5],segments:Number(match[6]),items,bytes:Number(match[8]),uniqueArchivedItems:unique}};
 }catch(error){if(error?.code==='footer_source_timeout'||error?.message==='footer_source_timeout')throw error;return unknown('read_failed');}
}
// AIR-344: the status readers' view of the pinned ledger, read once. An R2 ledger is streamed item by item and no item is
// kept: each one is counted as it is read (the same rules as ledgerCounts) and the per-status tallies are taken from the
// decisions, so the document is never held whole. A D1 ledger above READ_CAP is walked in LEDGER_PAGE rows with that
// page's decisions only; it is not counted as an empty `items` array and READ_CAP is not raised. A held, loading or
// unavailable marker fails closed and does not fall back to a stale R2 ledger once D1 is the authority.
// `confirmed` is every verified tmdbId (String of it, as the pipeline status counts), `recognized` only the truthy ones
// (as the footer counts). The returned `source` is the ledger's wrapper (programmeRunId, archive, ...) without items.
async function ledgerStatusAggregates(pinned,decisions,now=Date.now(),options={}){
 const counts=emptyDiscoveryCounts(),statuses={},confirmed=new Set(),recognized=new Set(),map=decisions||{};
 const add=(candidate,decision)=>{
  countDiscoveryItem(counts,candidate,decision,now);
  if(decision){statuses[decision.status]=(statuses[decision.status]||0)+1;if(decision.status==='verified'){confirmed.add(String(decision.tmdbId));if(decision.tmdbId)recognized.add(String(decision.tmdbId));}}
 };
 if(typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.streamActiveLedger==='function'){
  const walked=await DiscoveryAuthority.streamActiveLedger(pinned,(item,decision)=>add(item,decision),options);
  if(walked.handled){
   const source={programmeRunId:walked.programmeRunId,itemCount:walked.itemCount,ledgerMode:walked.ledgerMode,archive:walked.archive};
   if(source.ledgerMode&&source.archive?.source==='d1'){
    if(Number.isFinite(options.deadline)&&Date.now()>=options.deadline){const error=new Error('footer_source_timeout');error.code='footer_source_timeout';throw error;}
    source.ledger=await provenGenerationLedger(pinned,source.programmeRunId,options);
   }
   return {source,counts:ledgerCountsFrom(source,counts),statuses,confirmed,recognized};
  }
 }
 let streamed=false,loaded;
 ledgerProofExpired(options);
 try{loaded=await loadJSON(pinned,'epg/discovery-latest.json',{item:item=>{streamed=true;add(item,map[item?.key]);return null;}});}
 catch(e){
  // A stored document without an `items` array is refused by the streamed reader; a whole parse reads it as before.
  if(e?.code==='footer_source_timeout'||e?.message==='footer_source_timeout')throw e;
  if(e?.message!=='Discovery ledger JSON is incomplete')throw e;
  ledgerProofExpired(options);
  streamed=false;loaded=await loadJSON(pinned,'epg/discovery-latest.json');
 }
 if(!streamed){
  if(loaded?.paged){const error=new Error('discovery_bounded');error.code='discovery_bounded';throw error;}
  for(const item of loaded?.items||[])add(item,map[item.key]);
 }
 const source=loaded?{...loaded,items:undefined}:null;
 if(source?.ledgerMode&&source.archive?.source==='d1'){ledgerProofExpired(options);source.ledger=await provenGenerationLedger(pinned,source.programmeRunId,options);}
 return {source,counts:ledgerCountsFrom(source,counts),statuses,confirmed,recognized};
}
// The public status still reports the retired variant-search counters. They stay zero: the Worker does not plan those searches.
const VARIANT_DIAGNOSTIC={variantCalls:0,variantErrors:0,variantThrottled:0,variantSkipped:0};
const DISCOVERY_SCORE_PREVIEW_KEY='epg/discovery-score-preview.json';
function filmScorerCandidate(film){return {tmdbId:String(film.tmdbId),title:film.title||'',original:film.original||'',aliases:film.aliases||[],year:film.year??null,runtime:film.runtime??null,trusted:film.canonicalIdentity==='tmdb:'+film.tmdbId};}
function knownScorerCandidates(aliasIndex,candidate){return [...(aliasIndex.get(candidate.normalizedTitle)?.values()||[])].filter(film=>film?.tmdbId).map(filmScorerCandidate);}
// AIR-746: the paged chunk reads the whole catalog only to index titles and to look a few Films up. The index needs these fields of a catalog Film and no more: the alias index
// (`tmdbId`, `title`, `original`, `aliases`), the scorer and competitor rows (`year`, `runtime`, `canonicalIdentity`), the legacy alias scan (`movieTitles`), and the id the Film is stored under.
// The projection is built as each row is parsed (the existing `project` option of the catalog read), so the whole-catalog payload (people, synopsis, posters, every showing) is never held.
// A projected Film is marked with a symbol that is neither enumerated nor serialized; the chunk reads the stored record of a Film (`hydrateCatalogFilms`) before it reads any other field of it,
// hands it to the admission gate or writes it back. A catalog that is not a projection (the R2 document path) carries no mark and is used as it is.
const CATALOG_INDEX_FIELDS=['id','tmdbId','canonicalIdentity','title','original','aliases','year','runtime','movieTitles'];
const CATALOG_INDEX_MARK=Symbol.for('iptv.discovery.catalogIndexProjection');
function catalogIndexProjection(film){
 if(!film||typeof film!=='object'||Array.isArray(film))return film;
 const out={};
 for(const field of CATALOG_INDEX_FIELDS)if(Object.hasOwn(film,field))out[field]=film[field];
 Object.defineProperty(out,CATALOG_INDEX_MARK,{value:true});
 return out;
}
const isCatalogIndexProjection=film=>!!film&&typeof film==='object'&&film[CATALOG_INDEX_MARK]===true;
// Replaces the projected entries named by `keys` with their stored records, in one by-id read of the chunk's own lease (`readAdmissionRecords`: one statement that carries the lease and gate checks of the writes).
// A lost lease is the typed `discovery_lease`, a moved gate the typed `discovery_fence`; a Film that the index knows but the read does not return was retired or replaced since the index was read and is
// the typed fence too: the chunk stops instead of continuing on a partial record.
async function hydrateCatalogFilms(env,films,keys,lease){
 const need=[...new Set((keys||[]).map(String))].filter(key=>isCatalogIndexProjection(films[key]));
 if(!need.length)return 0;
 const read=typeof DiscoveryAuthority==='undefined'||typeof DiscoveryAuthority.readAdmissionRecords!=='function'?null:await DiscoveryAuthority.readAdmissionRecords(env,need,{lease});
 if(!(read instanceof Map))throw Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
 for(const key of need){
  const stored=read.get(key);
  if(!stored||typeof stored!=='object')throw Object.assign(new Error('discovery_fence'),{code:'discovery_fence'});
  films[key]=stored;
 }
 return need.length;
}
function verifiedConfirmation(decision,tmdbId){const id=String(tmdbId);return decision?.status==='verified'&&String(decision.tmdbId)===id?{authority:'verified_decision',tmdbId:id,evidence:{decision:{status:'verified',tmdbId:id,observationKey:decision.observationKey??null}}}:null;}
function discoveryGateFacts(candidate,decision,now){const evidenceKey=candidateEvidence(candidate),same=!decision?.evidenceKey||decision.evidenceKey===evidenceKey;return {eligible:resolutionActionability(candidate,decision,now),activity:candidateActivity(candidate,now),evidenceChanged:!!decision&&!same,terminal:!!(decision?.terminalReason&&same&&!descriptionRecheck(candidate,decision))};}
function detailCompetitors(aliasIndex,candidate,tmdbId,forms=[]){
 const keys=[],seen=new Set();
 const add=value=>{const key=norm(value||'');if(!key||seen.has(key))return;seen.add(key);keys.push(key);};
 add(candidate?.normalizedTitle);for(const form of forms)add(form);
 const films=new Map();
 for(const key of keys)for(const film of aliasIndex.get(key)?.values()||[]){
  if(!film?.tmdbId||String(film.tmdbId)===String(tmdbId)||films.has(String(film.tmdbId)))continue;
  films.set(String(film.tmdbId),{tmdbId:String(film.tmdbId),title:film.title||'',original:film.original||'',aliases:film.aliases||[],year:film.year??null});
 }
 return [...films.values()];
}
function structuralCompetitorForms(score){const form=score?.titleBasis?.structural?.form;return form?[form]:[];}
// Policy holds that keep their own reason on the durable decision (ADR 0150, ADR 0168).
// The TV-show hold reads the ten top-billed role names from the credits that the detail request already carries.
const TOP_BILLED_ROLES=10;
const POLICY_HOLD_REASONS=new Set(['concert_recording_ambiguous','genre_evidence_missing','tv_show_cast','new_film_title_not_exact','new_film_year_unknown','new_film_runtime_mismatch']);
function tmdbDetailFromMovie(movie){
 const aliases=[...(movie?.alternative_titles?.titles||[]).map(item=>item?.title),...(movie?.translations?.translations||[]).map(item=>item?.data?.title)].filter(Boolean);
 return {authority:'tmdb_detail',tmdbId:movie?.id==null?null:String(movie.id),evidence:{movie:{id:movie?.id??null,title:movie?.title||'',original:movie?.original_title||'',aliases,year:Number(String(movie?.release_date||'').slice(0,4))||null,runtime:movie?.runtime??null,overview:typeof movie?.overview==='string'?movie.overview.slice(0,2000):'',genres:(movie?.genres||[]).map(genre=>genre&&typeof genre==='object'?{id:genre.id??null,name:genre.name||''}:genre).filter(Boolean),genreIds:(movie?.genres||[]).map(genre=>Number(genre?.id)).filter(id=>Number.isFinite(id)&&id>0),video:movie?.video===true,characters:(movie?.credits?.cast||[]).slice(0,TOP_BILLED_ROLES).map(role=>role?.character||'')}}};
}
function gateScoredCandidate(env,source,candidate,score,decisions,films,now,extra={}){
 const tmdbId=score.acceptedTmdbId==null?null:String(score.acceptedTmdbId),film=tmdbId?films['tmdb_'+tmdbId]||null:null,decision=decisions[candidate.key];
 // AIR-746: the gate reads genres, synopsis and the identity of the accepted Film. A projected Film has none of them, and a verdict taken on it would be taken on a partial record.
 if(isCatalogIndexProjection(film))throw new Error('discovery_catalog_film_not_hydrated');
 const durations=[...(candidate.durations||[]),candidate.duration].filter(value=>Number.isFinite(value));
 return acceptScoredIdentity({score,observationKey:candidate.key,pinnedProgrammeRunId:env.epgPin?.programmeRunId||source.programmeRunId||null,observationProgrammeRunId:source.programmeRunId||null,discovery:discoveryGateFacts(candidate,decision,now),film,newFilm:extra.newFilm===true,observation:{normalizedTitle:candidate.normalizedTitle||'',year:candidate.year??null,durations,categories:candidate.categories||[],description:candidate.description??null},competitors:extra.competitors||[],namesakes:extra.namesakes??null,tmdbDetail:extra.tmdbDetail||null,confirmation:tmdbId?verifiedConfirmation(decision,tmdbId):null,appliedObservationKeys:decision?.status==='verified'&&String(decision.tmdbId)===tmdbId?[candidate.key]:[]});
}
function recordNeedsVerification(decisions,candidate,score,now=Date.now(),reason=null){
 const evidenceKey=candidateEvidence(candidate),previous=decisions[candidate.key],same=previous?.status==='needs_verification'&&previous.evidenceKey===evidenceKey,attempts=same?(previous.attempts||0)+1:1,terminal=attempts>=DISCOVERY_ATTEMPT_LIMIT;
 decisions[candidate.key]={status:'needs_verification',gateRevision:DESCRIPTION_GATE_REVISION,attempts,evidenceKey,lastAttemptAt:new Date(now).toISOString(),checkedAt:new Date(now).toISOString(),retryAt:terminal?null:new Date(now+Math.min(7,2**(attempts-1))*86400000).toISOString(),terminalReason:terminal?'awaiting_confirmation':null,...(reason?{reason}:{}),scoring:{scorerVersion:score.scorerVersion,status:score.status,reason:score.reason,acceptedTmdbId:score.acceptedTmdbId??null},...ownerMarkerCarry(previous)};
}
function scorePreview(candidate,score,gate,proposed){const row={observationKey:candidate.key,outcome:gate.outcome,reason:gate.reason,scoring:{scorerVersion:score.scorerVersion,status:score.status,reason:score.reason,confidence:score.confidence,score:score.score,acceptedTmdbId:score.acceptedTmdbId}};if(proposed?.length)row.proposedCandidates=proposed;if(gate.competingEditions?.length)row.competingEditions=gate.competingEditions;return row;}
function descriptionProvenance(gate){const value=gate.transition?.detail?.descriptionMatch;return value==null?{}:{descriptionMatch:value};}
function searchHitCandidate(movie){return {tmdbId:String(movie.id),title:movie.title,original:movie.original_title,year:Number(movie.release_date?.slice(0,4))||null,runtime:movie.runtime??null,trusted:false};}
// ADR 0304: the catalog answers a title only with an exact-title candidate the observed year does not contradict. A same-title Film of
// another year does not stop the TMDB search; acceptance rules are unchanged.
function catalogAnswersTitle(score){return score.considered.some(row=>row.title.quality===1&&row.year.relation!=='year_conflict');}
async function scoredSearchCandidates(query,candidate){
 const found=[];
 for(const language of /[іїєґ]/i.test(candidate.title)?['uk-UA','ru-RU']:['ru-RU','uk-UA']){
  const search=await query('search/movie?'+new URLSearchParams({query:candidate.title,language,include_adult:'false',...(candidate.year?{year:String(candidate.year)}:{})}));
  const exact=(search.results||[]).filter(movie=>[movie.title,movie.original_title].some(title=>norm(title)===candidate.normalizedTitle)&&(!candidate.year||Math.abs(Number(movie.release_date?.slice(0,4))-candidate.year)<=1));
  for(const movie of exact)found.push(searchHitCandidate(movie));
  if(exact.length)break;
 }
 return found;
}
// The preview is the last chunk's scored outcomes for the pinned generation; a preview of another generation is stale.
// `mode` and `cutover` are fixed to `on`: the scored gate is the only resolver, kept in the shape readers already parse.
function scorePreviewSummary(preview,currentProgrammeRunId){
 const previewRun=preview?.programmeRunId??null,current=currentProgrammeRunId??null,stale=!!preview&&previewRun!==current;
 const items=!stale&&preview?.items&&typeof preview.items==='object'?Object.values(preview.items):[];
 const outcomes={needs_verification:0,candidate_decision:0,trusted_acceptance:0,already_applied:0,detail_verified:0,refused:0,other:0},reasons={};
 for(const item of items){const outcome=item?.outcome;if(Object.prototype.hasOwnProperty.call(outcomes,outcome))outcomes[outcome]++;else outcomes.other++;if(item?.reason)reasons[item.reason]=(reasons[item.reason]||0)+1;}
 return {mode:'on',programmeRunId:previewRun,currentProgrammeRunId:current,stale,rows:items.length,outcomes,reasons,needsConfirmation:outcomes.needs_verification,cutover:'on'};
}
async function saveScorePreview(env,source,preview,fence=null){if(fence)await fence();await saveJSON(env,DISCOVERY_SCORE_PREVIEW_KEY,{schemaVersion:1,mode:'on',programmeRunId:source.programmeRunId||null,items:preview});}
// AIR-1059 / AIR-1061: the Discovery archive head on the D1 marker row, the only pointer of the archive. These three functions are the whole
// authority seam of the writer (offline harnesses without D1 replace them, scripts/discovery-archive-head-standin.mjs).
async function discoveryArchiveHead(env){
 if(typeof DiscoveryAuthority==='undefined')return {state:'absent'};
 return DiscoveryAuthority.readArchiveHead(env);
}
// The published generation and run the head advance is bound to.
async function discoveryArchivePublication(env){
 return typeof PublishedEpg==='undefined'?null:PublishedEpg.currentGeneration(env);
}
async function advanceDiscoveryArchiveHead(env,advance){
 return DiscoveryAuthority.advanceArchiveHead(env,advance);
}
// The existence guard of the routes that are not archive-aware: only a `d1` head with no manifest is a proven empty archive (`absent` is the local
// stand-in without a Discovery domain, which has none). Every other state answers as present.
async function discoveryArchivePresent(env){
 const head=await discoveryArchiveHead(env);
 return !(head.state==='absent'||(head.state==='d1'&&head.manifestId===null));
}
// `takeDiscoveryLease` answers the lease and, when none was taken, why (a typed busy). `acquireDiscoveryLease`
// keeps its old shape (the lease or null) for every caller that treats a missing lease as busy.
async function takeDiscoveryLease(env,role=null){
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready){
   const published=await publishedPointer(env);
   const taken=await DiscoveryAuthority.acquireLease(env,{programmeRunId:published?.programmeRunId??null,...(role?{role}:{})});
   if(taken.lease)env.discoveryLease=taken.lease;
   return {lease:taken.lease,busy:taken.busy||null};
  }
 }
 const object=await env.BUCKET.get(DISCOVERY_LEASE_KEY),old=object?await object.json():null;
 if(old?.expiresAt>Date.now())return {lease:null,busy:null};
 const lease={id:crypto.randomUUID(),expiresAt:Date.now()+90000},saved=await env.BUCKET.put(DISCOVERY_LEASE_KEY,JSON.stringify(lease),{onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
 return {lease:saved===null?null:lease,busy:null};
}
async function acquireDiscoveryLease(env,role=null){return (await takeDiscoveryLease(env,role)).lease;}
// AIR-154: a chunk renews its lease immediately before every durable write. Renewal fails as soon as
// another hop holds the lease, so a hop that stalled past the lease TTL cannot write over its successor;
// expiry therefore means the hop has been silent for a whole TTL, which is the quiescence a resume needs.
// The fence is passed into every helper that writes, so each independent write (both catalog copies, the programme
// showing, the prediction-queue checkpoint, the score preview) renews first; the residual window is one storage write
// of the old hop that is already in flight and itself lasts longer than the TTL.
async function renewDiscoveryLease(env,lease){
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready){
   const published=await publishedPointer(env);
   const renewed=await DiscoveryAuthority.renewLease(env,lease,{programmeRunId:published?.programmeRunId??null});
   return renewed.ok===true;
  }
 }
 const object=await env.BUCKET.get(DISCOVERY_LEASE_KEY);if(!object)return false;
 const current=await object.json();if(current?.id!==lease.id)return false;
 const next={...current,expiresAt:Date.now()+90000},saved=await env.BUCKET.put(DISCOVERY_LEASE_KEY,JSON.stringify(next),{onlyIf:{etagMatches:object.etag}});
 if(saved===null)return false;lease.expiresAt=next.expiresAt;return true;
}
const leaseLostError=()=>Object.assign(new Error('resolver lease lost'),{name:'LeaseLostError'});
async function releaseDiscoveryLease(env,lease){
 if(typeof DiscoveryAuthority!=='undefined'){
  const released=await DiscoveryAuthority.releaseLease(env,lease);
  if(released.handled)return;
 }
 const object=await env.BUCKET.get(DISCOVERY_LEASE_KEY);if(!object)return;const current=await object.json();if(current.id===lease.id)await env.BUCKET.put(DISCOVERY_LEASE_KEY,JSON.stringify({...lease,expiresAt:0}),{onlyIf:{etagMatches:object.etag}});}
async function tmdbRequest(env,path,options={}){
 if(env.TMDB_REQUEST_INTERVAL_MS!==0)await new Promise(resolve=>setTimeout(resolve,200));
 // AIR-604 (ADR 0211 decision 5): the shared TMDB cooldown. `off` (the default) and an unavailable state send exactly the request of today; an enforced cooldown skips the request and
 // maps to the existing not-now path (`retryAt`), which charges no attempt; a 429, a challenge or a 403 of a sent request writes the cooldown (observe and enforce).
 let response;
 const coordination=upstreamCoordinator(env,'discovery'),request=['https://api.themoviedb.org/3/'+path,{headers:{Authorization:'Bearer '+env.TMDB_API_READ_ACCESS_TOKEN,Accept:'application/json'},signal:AbortSignal.timeout(options.timeoutMs>0?Math.min(12000,options.timeoutMs):12000)}];
 try{response=coordination?await coordination.fetch(fetch,...request,{scope:'tmdb'}):await fetch(...request);}
 catch(error){if(error?.code==='upstream_cooldown'){const skipped=new Error('TMDB upstream cooldown');skipped.retryAt=new Date(error.until).toISOString();skipped.upstreamCooldown=true;throw skipped;}throw error;}
 if(!response.ok){const error=new Error('TMDB HTTP '+response.status);if(response.status===429){error.retryAt=new Date(Date.now()+Math.max(30,Math.min(3600,Number(response.headers.get('Retry-After'))||60))*1000).toISOString();}throw error;}return coordinatedJson(coordination,'tmdb',response);
}
// AIR-503 / ADR 0158: the titles the movie authority itself gives one TMDB movie. This is movie provenance; an EPG title is never part of it.
function movieAuthorityTitles(movie){
 const localized=(movie?.translations?.translations||[]).filter(item=>['ru','uk','en'].includes(item.iso_639_1)).map(item=>item.data?.title);
 const alternates=(movie?.alternative_titles?.titles||[]).filter(item=>['RU','UA','US','GB'].includes(item.iso_3166_1)).map(item=>item.title);
 return [...new Set([movie?.title,movie?.original_title,...localized,...alternates].filter(Boolean))];
}
// AIR-721: the language TMDB EXPLICITLY states for the title of this response. The request asks for ru-RU and the same response lists `translations`, each tagged with its own iso_639_1: the title is Russian only when that list holds a
// `ru` translation whose own title is this very value. Nothing is inferred from Cyrillic letters, the request locale or a difference from the original title; no match is no claim. The result is the provenance the Film
// admission carries to the canonical localization source (the shape `declaredLanguage` of src/localization-resolution.js reads), or null. An unchanged value keeps its first observation time, so a re-read is not a new observation.
function movieTitleSource(movie,old=null,now=()=>new Date().toISOString()){
 const title=typeof movie?.title==='string'?movie.title.trim():'';
 if(!title)return null;
 const hit=(movie?.translations?.translations||[]).some(item=>item?.iso_639_1==='ru'&&typeof item?.data?.title==='string'&&item.data.title.trim()===title);
 if(!hit)return null;
 const kept=old?.titleSource&&typeof old.titleSource==='object'&&old.titleSource.languageValue===title&&typeof old.titleSource.observedAt==='string'?old.titleSource.observedAt:null;
 // The verified ORIGINAL title of the same response (never the legacy `candidate.title` fallback of the record's own `original`), so the canonical write never takes a localized or EPG title for it.
 const original=typeof movie?.original_title==='string'&&movie.original_title.trim()?movie.original_title.trim():null;
 return {source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:title,...(original?{originalTitle:original}:{}),observedAt:kept||now()};
}
function catalogFilmFromDetail(movie,candidate,old,programmeRunId,id,writeAvailability=true){
 // AIR-746: this record is written back whole; built from a projection it would drop every field the projection does not carry.
 if(isCatalogIndexProjection(old))throw new Error('discovery_catalog_film_not_hydrated');
 const people=(entries,prefix)=>(entries||[]).slice(0,10).map(person=>({id:prefix+'/'+person.id,name:person.name,original:person.name}));
 const localized=(movie.translations?.translations||[]).filter(item=>['ru','uk','en'].includes(item.iso_639_1)).map(item=>item.data?.title);
 const alternates=(movie.alternative_titles?.titles||[]).filter(item=>['RU','UA','US','GB'].includes(item.iso_3166_1)).map(item=>item.title);
 const record={...(old||{}),discoveredAt:old?.discoveredAt||new Date().toISOString(),id,tmdbId:String(movie.id),url:'https://www.themoviedb.org/movie/'+movie.id,title:movie.title||candidate.title,original:movie.original_title||candidate.title,aliases:[...new Set([...(old?.aliases||[]),...movieAuthorityTitles(movie)])],movieTitles:[...new Set([...(old?.movieTitles||[]),...movieAuthorityTitles(movie)])],year:Number(movie.release_date?.slice(0,4))||candidate.year,genres:(movie.genres||[]).map(genre=>genre.name),synopsis:movie.overview||candidate.description||null,runtime:movie.runtime,poster:movie.poster_path?'https://image.tmdb.org/t/p/w342'+movie.poster_path:null,directors:people((movie.credits?.crew||[]).filter(person=>person.job==='Director'),'tmdb_director'),actors:people(movie.credits?.cast,'tmdb_actor')};
 const titleSource=movieTitleSource(movie,old);
 if(titleSource)record.titleSource=titleSource;else delete record.titleSource;
 return touchCanonicalFilm(record,candidate,programmeRunId,writeAvailability,true);
}
// AIR-503: an EPG title is evidence of an airing, not a title of the Film. A new normalized title key joins the aliases only when the
// identity of the observation was confirmed independently (`tmdb_detail`, `owner`). A spelling of a key the Film already has is cosmetic and
// is kept. `movieTitles` (movie-authority provenance) is never written here.
const INDEPENDENT_TITLE_SOURCES=new Set(['tmdb_detail','owner']);
const independentTitleEvidence=decision=>INDEPENDENT_TITLE_SOURCES.has(decision?.identitySource);
const aliasTitleKey=value=>value?epgTitleParts(value).normalizedTitle:'';
function touchCanonicalFilm(film,candidate,programmeRunId,writeAvailability=true,learnEpgTitles=false){
 if(isCatalogIndexProjection(film))throw new Error('discovery_catalog_film_not_hydrated');
 const known=new Set([film.title,film.original,...(film.aliases||[])].map(aliasTitleKey).filter(Boolean));
 const observed=[candidate.title,...(candidate.rawTitles||[])].filter(Boolean).filter(title=>learnEpgTitles||known.has(aliasTitleKey(title)));
 const aliases=[...new Set([...(film.aliases||[]),...observed])];
 if(writeAvailability===false)return stripCatalogAvailability({...film,canonicalIdentity:'tmdb:'+film.tmdbId,aliases});
 const explicit=Array.isArray(candidate.shows),incoming=explicit?dedupeShows(candidate.shows):null,same=!!programmeRunId&&film.showsProgrammeRunId===programmeRunId;
 const shows=incoming===null?film.shows||[]:same?dedupeShows([...(film.shows||[]),...incoming]):incoming;
 const hotEnteredAt=candidateIsHot(candidate)&&!filmIsHot(film)?new Date().toISOString():film.hotEnteredAt;
 return {...film,hotEnteredAt,canonicalIdentity:'tmdb:'+film.tmdbId,aliases,shows,showsProgrammeRunId:explicit&&programmeRunId?programmeRunId:film.showsProgrammeRunId||null,epgLastAiring:Math.max(film.epgLastAiring||0,candidate.lastAiring||0)};
}
async function publishedPointer(env){
 if(typeof PublishedEpg!=='undefined'){
  const live=await PublishedEpg.currentGeneration(env);
  if(live)return {authority:'d1',programmeRunId:live.programmeRunId,phase:live.phase,etag:live.fence};
 }
 const pointer=await env.BUCKET.get(EPG_GENERATION_KEY),generation=pointer?await pointer.json():null;
 return {authority:'r2',programmeRunId:generation?.programmeRunId??null,phase:generation?.phase??null,etag:pointer?.etag??null};
}
const DISCOVERY_FENCE_COLLISION_RETRIES=2,DISCOVERY_FENCE_COLLISION_DEFER_MS=30000;
// The authority gate still names this run and is ready: a fence refusal then was a generation-counter collision, not a switch of the published run.
async function authorityStillOwnsRun(env,runId){
 if(typeof DiscoveryAuthority==='undefined')return true;
 const gate=await DiscoveryAuthority.readAuthority(env);
 return !!gate.ready&&gate.transfer!=='loading'&&(gate.programmeRunId??null)===runId;
}
async function publishedGenerationMatches(env,seenRunId){
 const generation=await publishedPointer(env);
 return !(generation?.phase==='published'&&seenRunId&&generation.programmeRunId!==seenRunId);
}
// AIR-687 (second delivery): what a thrown `discovery_fence` means is decided from the authoritative state read back AFTER the refusal, never from how complete the error's own classification is. The first delivery retried
// only a proven batch CHECK collision, so a refusal with no cause (a read-side generation compare, a direct throw, a partial diagnostic) fell through to `stage: error` and an hour gate (20:00 Madrid, 27 Nov 2026).
// Two decisions are kept apart. WRITE safety is unchanged and is not decided here: the refused hop writes nothing more (its candidate data is never written by a hop that lost the fence), and every read and write of the next
// chunk is fenced again. WAKE is decided here: whether the series needs another chunk. It does, whenever the refusal can still clear: a lost or expired hop lease (the next chunk takes a fresh one), a pointer or authority that is
// temporarily unreadable, missing or not ready, a hold or a loading transfer (their own busy times apply in the next chunk). Only a state that positively shows the series is superseded (the pointer names another run as
// `published`, or the authority is bound to another run) needs no further chunk of this series; that keeps the fail-closed `error` record (the Workflow plan then stops it as `stale_generation`).
// The assessment is read-only: it reads the pointer, the authority gate and the stored lease and compares the lease id and expiry; it never renews or writes.
const FENCE_CAUSES=['generation_moved','batch_fence','batch_check','read_or_direct'];
const FENCE_BASES=['state_confirmed','state_unreadable','pointer_unconfirmed','authority_not_ready','authority_held','authority_loading','lease_lost','other_programme','run_superseded'];
async function assessFenceRefusal(env,error,programmeRunId,lease){
 const checked=/CHECK constraint failed/i.test(String(error?.cause?.message||''));
 let cause=checked?(Number.isInteger(error?.fenceGeneration)?'batch_fence':'batch_check'):'read_or_direct';
 let pointer,gate=null,held=null;
 try{
  pointer=await publishedPointer(env);
  if(typeof DiscoveryAuthority!=='undefined')gate=await DiscoveryAuthority.readAuthority(env);
  held=lease?await readDiscoveryLeaseValue(env):null;
 }catch{return {revalidate:true,cause,basis:'state_unreadable'};}
 if(gate&&cause==='batch_fence'&&Number(gate.generation)>error.fenceGeneration)cause='generation_moved';
 if(pointer?.phase==='published'&&pointer.programmeRunId&&pointer.programmeRunId!==programmeRunId)return {revalidate:false,cause,basis:'run_superseded'};
 if(gate?.ready&&gate.programmeRunId&&gate.programmeRunId!==programmeRunId)return {revalidate:false,cause,basis:'other_programme'};
 if(pointer?.phase!=='published'||pointer.programmeRunId!==programmeRunId)return {revalidate:true,cause,basis:'pointer_unconfirmed'};
 if(gate){
  if(!gate.ready)return {revalidate:true,cause,basis:'authority_not_ready'};
  if(gate.held)return {revalidate:true,cause,basis:'authority_held'};
  if(gate.transfer==='loading')return {revalidate:true,cause,basis:'authority_loading'};
 }
 if(lease&&!(held&&held.id===lease.id&&Number(held.expiresAt)>Date.now()))return {revalidate:true,cause,basis:'lease_lost'};
 return {revalidate:true,cause,basis:'state_confirmed'};
}
// The wait before the next re-evaluation: it doubles from the short collision interval (a competing writer holds the counter for seconds) and is capped by the existing five-minute backoff of a chunk that made no progress
// (PAGED_BUDGET_BACKOFF_MS). There is no count-based hour tier: whatever blocks is re-read every re-evaluation, so the work resumes within the cap after the obstruction ends, a persistent refusal costs at most twelve
// light chunks an hour (a lease attempt and a few reads), and it stays visible through `fenceCollisions` and the monitor's zero-work loop rule.
// What the refused chunk really did before its final write was refused (its decisions, assignments and cheap-pass work are already durable and idempotent): carried into the re-evaluation checkpoint so the report counts it exactly
// once and the monitor sees real progress; without it (a refusal earlier in the chunk) the checkpoint carries none.
function fenceWork(summary){
 const count=value=>Number.isFinite(value)&&value>0?value:0;
 if(!summary||typeof summary!=='object')return {checked:0,remaining:null};
 return {checked:count(summary.checked),screenedOut:count(summary.screenedOut),reused:count(summary.reused),touched:count(summary.touched),added:count(summary.added),tmdbCalls:count(summary.tmdbCalls),deferred:count(summary.deferred),
  remaining:Number.isInteger(summary.remaining)?summary.remaining:null,cheapRemaining:Number.isInteger(summary.cheapRemaining)?summary.cheapRemaining:null,waitingRetry:count(summary.waitingRetry),assignment:summary.assignment&&typeof summary.assignment==='object'?summary.assignment:undefined,revalidation:summary.revalidation&&typeof summary.revalidation==='object'?summary.revalidation:undefined};
}
function fenceRevalidationDelayMs(count){return Math.min(DISCOVERY_FENCE_COLLISION_DEFER_MS*2**Math.max(0,Math.min(count,20)-1),PAGED_BUDGET_BACKOFF_MS);}
// AIR-684 (ADR 0219 decision 2): a revalidation reads a TMDB movie detail with credits and translations. The verified per-part versions of that response go to the Catalog Enrichment inbox as `source_changed`, for a Film that
// already holds a retained Discovery membership only, under the revalidation's own Discovery lease. It fetches nothing and writes no canonical table. -> 'written' | 'unchanged' | 'absent' | 'failed'. The module exists in the Worker
// scope only (offline imports of this file have none): without it, or before the schema is applied, the answer is 'absent' and the revalidation proceeds as before. A 'failed' answer is NOT swallowed: the caller must leave the
// verified outcome undone so the key stays eligible and the observation is made again (a verified change is never lost to a failed enqueue); the module has already woken the producer in case the write landed.
async function noteCatalogSourceChange(env,tmdbId,movie,lease){
 if(typeof CatalogEnrichmentDiscovery==='undefined')return 'absent';
 try{return (await CatalogEnrichmentDiscovery.emitSourceChanged(env,{tmdbId:String(tmdbId),movie,lease})).state;}catch{return 'failed';}
}
async function saveDiscoveredFilms(env,films,seenRunId,fence=null){
 if(typeof env.beforeCatalogWrite==='function'){const hook=env.beforeCatalogWrite;env.beforeCatalogWrite=null;await hook();}
 if(!await publishedGenerationMatches(env,seenRunId))return false;
 const generation=await publishedPointer(env);
 if(generation?.phase==='published'&&generation.programmeRunId===seenRunId){if(fence)await fence();await saveJSON(env,epgGenerationKey(seenRunId,'discovered-films.json'),films,{admission:{origin:'resolver',programmeRunId:seenRunId}});}
 // AIR-684 (ADR 0219 decision 3): this is the resolver run's own publication of the catalog, the one writer that declares an authoritative origin; every other caller of the catalog writer passes none.
 if(fence)await fence();await saveJSON(env,'epg/discovered-films.json',films,{admission:{origin:'resolver',programmeRunId:seenRunId}});return true;
}
// Owner-triggered poster hydration for catalog records that were stored without a poster: a permanent owner-only maintenance
// route behind the Worker's Cloudflare Access, with no switch of its own (the former CATALOG_POSTER_HYDRATION is retired, ADR
// 0048; `enabled` stays in the answers and is always true). It touches only the `poster`
// field of records with a verified TMDB identity, takes the asset from TMDB movie detail by that id (the same w342 form the
// discovery writer stores), and writes under the resolver lease with a separate compare-and-swap on each catalog copy. A dry run
// reads and counts only. Identity, aliases, shows, decisions, the generation pointer and every other key stay untouched.
const CATALOG_POSTER_LIMIT=20,CATALOG_POSTER_DEFAULT_LIMIT=10,CATALOG_POSTER_ID_SAMPLE=50;
// One compact index of terminal TMDB answers, keyed by the verified numeric TMDB id, not by a catalog id or a generation.
// A missing object is an empty index. Remembered answers are no_poster_on_tmdb (skipped until nextCheckAt, 90 days after
// checkedAt) and tmdb_id_mismatch (never returned to the ordinary queue). A mismatch is only a different valid positive
// numeric movie id. A 200 body with no such id is tmdb_failed. Transient failures are not stored.
const CATALOG_POSTER_NEGATIVES_KEY='epg/catalog-poster-negatives.json',CATALOG_POSTER_NEGATIVES_MAX=2000,CATALOG_POSTER_NEGATIVE_TTL_MS=90*24*60*60*1000,CATALOG_POSTER_TMDB_ID=/^[1-9]\d{0,11}$/;
function catalogPosterPresent(value){return typeof value==='string'&&value.startsWith('https://');}
function catalogPosterVerified(film){return !!film&&typeof film==='object'&&film.tmdbId!=null&&film.tmdbId!==''&&/^\d+$/.test(String(film.tmdbId))&&film.canonicalIdentity==='tmdb:'+String(film.tmdbId);}
function catalogPosterFromDetail(movie){const path=movie?.poster_path;return typeof path==='string'&&/^\/[A-Za-z0-9._-]+$/.test(path)?'https://image.tmdb.org/t/p/w342'+path:null;}
function catalogPosterMovieId(movie){
 const id=movie?.id;
 const text=typeof id==='number'&&Number.isSafeInteger(id)?String(id):typeof id==='string'?id:'';
 return CATALOG_POSTER_TMDB_ID.test(text)?text:null;
}
async function catalogPosterObject(env,key){const object=await env.BUCKET.get(key);return object?{key,etag:object.etag,films:await object.json()}:{key,etag:null,films:null};}
function catalogPosterMissing(sources){
 const records=new Map();
 for(const source of sources)for(const [id,film] of Object.entries(source.films||{})){if(!film||typeof film!=='object')continue;const seen=records.get(id);if(!seen)records.set(id,{id,film,missing:!catalogPosterPresent(film.poster)});else if(!catalogPosterPresent(film.poster))seen.missing=true;}
 const all=[...records.values()].sort((a,b)=>a.id.localeCompare(b.id,'en')),missing=all.filter(row=>row.missing);
 return {all,missing,verified:missing.filter(row=>catalogPosterVerified(row.film)),unverified:missing.filter(row=>!catalogPosterVerified(row.film))};
}
async function catalogPosterDetail(env,tmdbId){
 let lastError=null;
 for(let attempt=0;attempt<2;attempt++){
  try{return {movie:await tmdbRequest(env,'movie/'+tmdbId+'?language=ru-RU')};}
  catch(error){lastError=error;if(error?.retryAt)return {error:String(error.message||error),retryAt:error.retryAt,...(error.upstreamCooldown?{cooldown:true}:{})};}
 }
 return {error:String(lastError?.message||lastError||'TMDB request failed')};
}
// Outcomes that end a record's turn in a sweep. Every other outcome is retryable, and the cursor never moves past it.
const CATALOG_POSTER_TERMINAL=new Set(['hydrated','already_present','no_poster_on_tmdb','tmdb_id_mismatch','not_eligible']);
// The two catalog copies are separate R2 objects: each write is its own compare-and-swap, and nothing makes them atomic together.
// The guard runs immediately before every write attempt, including after a lost compare-and-swap: the published generation must
// still be the one the call started from, and the resolver lease must still be ours (renewed). A failed guard stops all writes.
async function catalogPosterGuard(env,programmeRunId,lease){
 const generation=await publishedPointer(env);
 const current=generation?.phase==='published'&&generation.programmeRunId?generation.programmeRunId:null;
 if(current!==programmeRunId)return 'generation_changed';
 if(!await renewDiscoveryLease(env,lease))return 'lease_lost';
 return null;
}
// Applies the fetched posters to one copy. Per record: `written` (set now), `present` (the copy already has a poster),
// `changed` (absent, or no longer the same verified id: never written), or the stop reason. Only `poster` is set; a lost
// compare-and-swap re-reads and retries once, and a second loss leaves the copy unwritten (`catalog_changed`).
async function catalogPosterApply(env,key,found,guard){
 let status={};
 for(let attempt=0;attempt<2;attempt++){
  status={};
  const current=await catalogPosterObject(env,key);
  if(!current.films){for(const row of found)status[row.id]='changed';return {key,written:false,reason:'absent',status};}
  const next={...current.films},applied=[];
  for(const row of found){
   const film=next[row.id];
   if(!catalogPosterVerified(film)||String(film.tmdbId)!==row.tmdbId)status[row.id]='changed';
   else if(catalogPosterPresent(film.poster))status[row.id]='present';
   else{next[row.id]={...film,poster:row.poster};applied.push(row.id);}
  }
  if(!applied.length)return {key,written:false,reason:'nothing_to_apply',status};
  const stop=await guard();
  if(stop){for(const id of applied)status[id]=stop;return {key,written:false,reason:stop,status};}
  if(typeof env.beforeCatalogPosterWrite==='function'){const hook=env.beforeCatalogPosterWrite;env.beforeCatalogPosterWrite=null;await hook(key);}
  const saved=await env.BUCKET.put(key,JSON.stringify(next),{onlyIf:{etagMatches:current.etag},httpMetadata:{contentType:'application/json'}});
  if(saved!==null){for(const id of applied)status[id]='written';return {key,written:true,reason:null,status};}
  for(const id of applied)status[id]='catalog_changed';
 }
 return {key,written:false,reason:'catalog_changed',status};
}
// AIR-515. With Discovery on D1 (mode d1, cutover open) the catalog and its posters are the `discovery_admission` rows: reads come from
// DiscoveryAuthority.routeRead and the one poster write is DiscoveryAuthority.applyPosters. Nothing reads or writes the R2 catalog
// objects then, and a D1 failure is a failure, never "no poster". The R2 path below exists only for offline stand-ins without DiscoveryAuthority (ADR 0162: no rollback toolchain).
const CATALOG_POSTER_D1_KEY='discovery_admission';
// Fail closed: the built Worker always has DiscoveryAuthority, so a missing binding, an absent or old schema or a marker that is not d1/open is an
// unavailable authority and never a reason to read or write the R2 catalog. The R2 path exists only where the symbol is absent (offline vm stand-ins).
async function catalogPosterD1Gate(env){
 if(typeof DiscoveryAuthority==='undefined')return {d1:false};
 const gate=await DiscoveryAuthority.readAuthority(env);
 if(!gate.ready)throw Object.assign(new Error('discovery_not_authoritative'),{code:'discovery_not_authoritative'});
 return {d1:true,gate};
}
async function catalogPosterD1Source(env,gate,programmeRunId){
 if(gate.transfer==='loading')throw Object.assign(new Error('discovery_incomplete'),{code:'discovery_incomplete'});
 if(programmeRunId&&gate.programmeRunId!==programmeRunId)throw Object.assign(new Error('discovery_fence'),{code:'discovery_fence'});
 const routed=await DiscoveryAuthority.routeRead(env,'epg/discovered-films.json');
 if(!routed.handled||!routed.value||typeof routed.value!=='object')throw Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});
 return {key:CATALOG_POSTER_D1_KEY,etag:'d1:'+gate.generation,films:routed.value};
}
async function catalogPosterApplyD1(env,found,programmeRunId,guard){
 const stop=await guard();
 if(stop)return {key:CATALOG_POSTER_D1_KEY,written:false,reason:stop,status:Object.fromEntries(found.map(row=>[row.id,stop]))};
 if(typeof env.beforeCatalogPosterWrite==='function'){const hook=env.beforeCatalogPosterWrite;env.beforeCatalogPosterWrite=null;await hook(CATALOG_POSTER_D1_KEY);}
 let applied;
 try{applied=await DiscoveryAuthority.applyPosters(env,found.map(row=>({filmId:row.id,tmdbId:row.tmdbId,poster:row.poster})),{lease:env.discoveryLease,programmeRunId});}
 catch(error){
  // A fence or conflict refusal rolled the batch back whole. Any other failure (D1 error, lost response) may or may not have committed: `write_uncertain`.
  const reason=error?.code==='discovery_fence'||error?.code==='discovery_conflict'?(await guard().catch(()=>'catalog_changed'))||'catalog_changed':'write_uncertain';
  return {key:CATALOG_POSTER_D1_KEY,written:false,reason,status:Object.fromEntries(found.map(row=>[row.id,reason]))};
 }
 const written=Object.values(applied.status).some(state=>state==='written');
 return {key:CATALOG_POSTER_D1_KEY,written,reason:written?null:'nothing_to_apply',status:applied.status};
}
// Display fields of an outcome, from the catalog record this call already read: bounded text and an integer year, never markup.
function catalogPosterDisplay(film){return {title:typeof film?.title==='string'&&film.title?film.title.slice(0,200):null,year:Number.isInteger(film?.year)?film.year:null};}
function catalogPosterOutcome(id,writes){
 const states=writes.map(write=>write.status[id]),writtenTo=writes.filter(write=>write.status[id]==='written').map(write=>write.key);
 if(states.includes('changed'))return {outcome:'skipped_changed',writtenTo};
 if(states.every(state=>state==='written'||state==='present'))return {outcome:writtenTo.length?'hydrated':'already_present',writtenTo};
 return {outcome:states.find(state=>state&&state!=='written'&&state!=='present')||'not_written',writtenTo};
}
// A present object that is not this schema is unreadable: the queue must not proceed as if no answer were remembered.
function catalogPosterNegativesParse(body){
 if(!body||typeof body!=='object'||Array.isArray(body)||body.schemaVersion!==1||!body.entries||typeof body.entries!=='object'||Array.isArray(body.entries))return null;
 const ids=Object.keys(body.entries);
 if(ids.length>CATALOG_POSTER_NEGATIVES_MAX)return null;
 const entries={};
 for(const id of ids){
  if(!CATALOG_POSTER_TMDB_ID.test(id))return null;
  const entry=body.entries[id];
  if(!entry||typeof entry!=='object'||Array.isArray(entry)||typeof entry.checkedAt!=='string'||!Number.isFinite(Date.parse(entry.checkedAt)))return null;
  if(entry.status==='tmdb_id_mismatch'){entries[id]={status:'tmdb_id_mismatch',checkedAt:entry.checkedAt};continue;}
  if(entry.status!=='no_poster_on_tmdb'||typeof entry.nextCheckAt!=='string'||!Number.isFinite(Date.parse(entry.nextCheckAt)))return null;
  entries[id]={status:'no_poster_on_tmdb',checkedAt:entry.checkedAt,nextCheckAt:entry.nextCheckAt};
 }
 return entries;
}
async function catalogPosterNegativesRead(env){
 const object=await env.BUCKET.get(CATALOG_POSTER_NEGATIVES_KEY);
 if(!object)return {ok:true,etag:null,entries:{}};
 let body=null;
 try{body=await object.json();}catch{return {ok:false,etag:object.etag||null};}
 const entries=catalogPosterNegativesParse(body);
 return entries?{ok:true,etag:object.etag||null,entries}:{ok:false,etag:object.etag||null};
}
// `actionable` is requested. `no_poster_held` waits for nextCheckAt. `identity_review` is never requested again by an ordinary call.
function catalogPosterVerdict(film,entries,nowMs){
 const entry=entries[String(film?.tmdbId)];
 if(!entry)return 'actionable';
 if(entry.status==='tmdb_id_mismatch')return 'identity_review';
 return Date.parse(entry.nextCheckAt)<=nowMs?'actionable':'no_poster_held';
}
function catalogPosterPartition(verified,entries,nowMs){
 const actionable=[],held=[],review=[];
 for(const row of verified){
  const verdict=catalogPosterVerdict(row.film,entries,nowMs);
  if(verdict==='actionable')actionable.push(row);
  else if(verdict==='identity_review')review.push(row);
  else held.push(row);
 }
 return {actionable,held,review};
}
function catalogPosterNegativesStale(entries,stillMissing){return Object.keys(entries).some(id=>!stillMissing.has(id));}
// Merges this call's terminal answers into the index and drops ids that are no longer a verified record without a poster.
// A lost compare-and-swap retries once from a fresh read. Anything not actually stored comes back in `unsaved`.
async function catalogPosterNegativesSave(env,current,additions,stillMissing,guard){
 let etag=current.etag,base=current.entries;
 for(let attempt=0;attempt<2;attempt++){
  if(attempt>0){
   const again=await catalogPosterNegativesRead(env);
   if(!again.ok)return {durable:false,unsaved:[...additions.keys()],reason:'unreadable',written:false};
   etag=again.etag;base=again.entries;
  }
  const entries={},unsaved=[];
  for(const [id,entry] of Object.entries(base))if(stillMissing.has(id))entries[id]=entry;
  const nowMs=Date.now(),checkedAt=new Date(nowMs).toISOString(),nextCheckAt=new Date(nowMs+CATALOG_POSTER_NEGATIVE_TTL_MS).toISOString();
  let count=Object.keys(entries).length;
  for(const [id,status] of additions){
   if(!entries[id]&&count>=CATALOG_POSTER_NEGATIVES_MAX){unsaved.push(id);continue;}
   if(!entries[id])count++;
   entries[id]=status==='no_poster_on_tmdb'?{status,checkedAt,nextCheckAt}:{status,checkedAt};
  }
  const ordered={};for(const id of Object.keys(entries).sort())ordered[id]=entries[id];
  const same=Object.keys(ordered).length===Object.keys(base).length&&Object.keys(ordered).every(id=>base[id]&&base[id].status===ordered[id].status&&base[id].checkedAt===ordered[id].checkedAt&&base[id].nextCheckAt===ordered[id].nextCheckAt);
  if(same)return {durable:true,unsaved,reason:unsaved.length?'index_full':null,written:false};
  const stop=await guard();
  if(stop)return {durable:false,unsaved:[...additions.keys()],reason:stop,written:false};
  if(typeof env.beforePosterNegativeWrite==='function'){const hook=env.beforePosterNegativeWrite;env.beforePosterNegativeWrite=null;await hook(env);}
  const options={httpMetadata:{contentType:'application/json'},onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}};
  const saved=await env.BUCKET.put(CATALOG_POSTER_NEGATIVES_KEY,JSON.stringify({schemaVersion:1,entries:ordered}),options);
  if(saved!==null)return {durable:true,unsaved,reason:unsaved.length?'index_full':null,written:true};
 }
 return {durable:false,unsaved:[...additions.keys()],reason:'cas_conflict',written:false};
}
// ADR 0179 decision 1: a verified admission whose complete TMDB movie detail carries `poster_path: null` is the answer "TMDB has no poster", so it is
// remembered at once, with no second request. Only that exact shape counts: a missing key, a malformed path, a missing id or title is an incomplete
// answer and is never recorded. Best effort: the index failing, being unreadable or full never blocks the admission; the film stays for the weekly
// catch-up. An id this index already knows is left alone (a remembered mismatch or a running hold is not overwritten).
function catalogPosterSeedable(movie){
 if(!movie||typeof movie!=='object'||Array.isArray(movie))return null;
 const id=catalogPosterMovieId(movie);
 if(!id||typeof movie.title!=='string'||!movie.title)return null;
 if(!Object.prototype.hasOwnProperty.call(movie,'poster_path')||movie.poster_path!==null)return null;
 return id;
}
async function catalogPosterSeedNegative(env,movie){
 try{
  const id=catalogPosterSeedable(movie);
  if(!id)return {seeded:false,reason:'not_seedable'};
  const current=await catalogPosterNegativesRead(env);
  if(!current.ok)return {seeded:false,reason:'unreadable'};
  if(current.entries[id])return {seeded:false,reason:'known'};
  const keep=new Set([...Object.keys(current.entries),id]);
  const saved=await catalogPosterNegativesSave(env,current,new Map([[id,'no_poster_on_tmdb']]),keep,()=>null);
  return {seeded:saved.durable&&!saved.unsaved.includes(id),reason:saved.reason};
 }catch{return {seeded:false,reason:'error'};}
}
// ADR 0179: the route and the weekly automatic path share this one core. It answers {status,payload} and never builds a Response, so the
// weekly handler reads the same outcomes without an HTTP hop and without Access. The route below only wraps the answer.
async function catalogPosterHydration(env,body={}){
 const result=await catalogPosterRun(env,body);
 return json(result.payload,result.status);
}
async function catalogPosterRun(env,body={},opts={}){
 const json=(payload,status=200)=>({payload,status});
 if(body.dryRun!==undefined&&typeof body.dryRun!=='boolean')return json({error:'Invalid dryRun'},400);
 if(body.limit!==undefined&&(!Number.isInteger(body.limit)||body.limit<1||body.limit>CATALOG_POSTER_LIMIT))return json({error:'Invalid limit'},400);
 if(body.cursor!==undefined&&body.cursor!==null&&(typeof body.cursor!=='string'||body.cursor.length>200))return json({error:'Invalid cursor'},400);
 if(body.expectedProgrammeRunId!==undefined&&(typeof body.expectedProgrammeRunId!=='string'||!body.expectedProgrammeRunId||body.expectedProgrammeRunId.length>200))return json({error:'Invalid expectedProgrammeRunId'},400);
 const dryRun=body.dryRun!==false,limit=body.limit??CATALOG_POSTER_DEFAULT_LIMIT,cursor=body.cursor||null,expected=body.expectedProgrammeRunId??null;
 // An explicit recheck names verified TMDB ids and is the only way past a remembered answer. It is one call, not a sweep.
 let recheckIds=null;
 if(body.recheck!==undefined){
  if(dryRun||body.cursor!==undefined||!Array.isArray(body.recheck)||body.recheck.length<1||body.recheck.length>limit)return json({error:'Invalid recheck'},400);
  recheckIds=[];
  for(const id of body.recheck){if(typeof id!=='string'||!CATALOG_POSTER_TMDB_ID.test(id)||recheckIds.includes(id))return json({error:'Invalid recheck'},400);recheckIds.push(id);}
 }
 const generation=await publishedPointer(env);
 const programmeRunId=generation?.phase==='published'&&generation.programmeRunId?generation.programmeRunId:null;
 // The caller's scope fence: a call bound to one published generation is refused, before any catalog read, lease, TMDB
 // request or write, once another generation (or none) is published.
 const fenced=current=>json({dryRun,enabled:true,error:'Programme generation changed',generationChanged:true,leaseLost:false,expectedProgrammeRunId:expected,programmeRunId:current},409);
 if(expected&&programmeRunId!==expected)return fenced(programmeRunId);
 let posterGate;
 try{posterGate=await catalogPosterD1Gate(env);}catch{return json({dryRun,enabled:true,error:'Discovery authority unavailable',storageUnavailable:true},503);}
 const posterD1=posterGate.d1;
 let sources;
 if(posterD1){
  try{sources=[await catalogPosterD1Source(env,posterGate.gate,programmeRunId)];}
  catch(error){
   if(error?.code==='discovery_fence'&&programmeRunId&&posterGate.gate.programmeRunId!==programmeRunId)return fenced(posterGate.gate.programmeRunId??null);
   return json({dryRun,enabled:true,error:'Discovery catalog unavailable',storageUnavailable:true},503);
  }
 }else{
  sources=[await catalogPosterObject(env,'epg/discovered-films.json')];
  if(programmeRunId)sources.push(await catalogPosterObject(env,epgGenerationKey(programmeRunId,'discovered-films.json')));
 }
 const counts=catalogPosterMissing(sources);
 const negatives=await catalogPosterNegativesRead(env);
 if(!negatives.ok)return json({dryRun,enabled:true,error:'Poster negatives unreadable',negativesReadable:false},503);
 const part=catalogPosterPartition(counts.verified,negatives.entries,Date.now());
 const summary={programmeRunId,catalogRecords:counts.all.length,missingPoster:counts.missing.length,verifiedMissing:counts.verified.length,unverifiedMissing:counts.unverified.length,actionable:part.actionable.length,noPosterHeld:part.held.length,identityReview:part.review.length};
 if(dryRun)return json({dryRun:true,enabled:true,...summary,ids:part.actionable.slice(0,CATALOG_POSTER_ID_SAMPLE).map(row=>row.id)});
 // ADR 0179 (R1): the weekly path with nothing due asks nobody and takes nothing: no TMDB credential check, no resolver lease, no write of any kind. The owner route
 // keeps its semantics (it still takes the lease and may clean stale remembered answers); only the automatic caller passes `skipWhenNothingDue`.
 if(opts.skipWhenNothingDue&&!recheckIds&&!part.actionable.some(row=>!cursor||row.id.localeCompare(cursor,'en')>0))return json({dryRun:false,enabled:true,...summary,recheck:false,requested:limit,processed:0,hydrated:0,outcomes:[],writes:[],negatives:{persisted:true,reason:null,written:false},retryable:[],generationChanged:false,leaseLost:false,retryAt:null,done:true,nextCursor:null,remainingAfterCursor:0,nothingDue:true});
 if(!env.TMDB_API_READ_ACCESS_TOKEN)return json({error:'TMDB is not configured'},503);
 const takenLease=await takeDiscoveryLease(env),lease=takenLease.lease;
 // ADR 0135: a paused admission keeps the one admin-visible text (`resolver_busy`) and adds the closed reason, so it is a wait and not a fault.
 if(!lease)return json({dryRun:false,enabled:true,error:'Resolver is writing the catalog',...(takenLease.busy?.kind==='epg_priority'?{reason:'epg_priority',nextCatchUpAt:takenLease.busy.nextCatchUpAt??null}:{}),...summary},409);
 try{
  if(expected){
   const latest=await publishedPointer(env);
   const current=latest?.phase==='published'&&latest.programmeRunId?latest.programmeRunId:null;
   if(current!==expected)return fenced(current);
  }
  // The ordinary queue is the actionable part only. A recheck names ids and ignores both the cursor and remembered answers.
  // Slots keep the owner's order: a named id that is not a verified record without a poster is not_eligible and is not sent to TMDB.
  let queue,batch,recheckSlots=null;const outcomes=[];
  if(recheckIds){
   const verifiedByTmdb=new Map(counts.verified.map(row=>[String(row.film.tmdbId),row]));
   batch=[];recheckSlots=[];
   for(const id of recheckIds){
    const row=verifiedByTmdb.get(id);
    if(row){batch.push(row);recheckSlots.push(row.id);continue;}
    const known=counts.all.find(item=>String(item.film?.tmdbId)===id);
    recheckSlots.push({id:known?known.id:'tmdb:'+id,tmdbId:id,...(known?catalogPosterDisplay(known.film):{title:null,year:null}),outcome:'not_eligible'});
   }
   queue=batch;
  }else{queue=part.actionable.filter(row=>!cursor||row.id.localeCompare(cursor,'en')>0);batch=queue.slice(0,limit);}
  const found=[];
  let retryAt=null,retryCooldown=false;
  for(const row of batch){
   const tmdbId=String(row.film.tmdbId),shown=catalogPosterDisplay(row.film);
   if(retryAt){outcomes.push({id:row.id,tmdbId,...shown,outcome:'not_attempted'});continue;}
   const detail=await catalogPosterDetail(env,tmdbId);
   if(detail.retryAt){retryAt=detail.retryAt;retryCooldown=detail.cooldown===true;outcomes.push({id:row.id,tmdbId,...shown,outcome:'rate_limited'});continue;}
   if(detail.error){outcomes.push({id:row.id,tmdbId,...shown,outcome:'tmdb_failed',error:detail.error});continue;}
   const movieId=catalogPosterMovieId(detail.movie);
   if(!movieId){outcomes.push({id:row.id,tmdbId,...shown,outcome:'tmdb_failed',error:'TMDB detail has no movie id'});continue;}
   if(movieId!==tmdbId){outcomes.push({id:row.id,tmdbId,...shown,outcome:'tmdb_id_mismatch'});continue;}
   const poster=catalogPosterFromDetail(detail.movie);
   if(!poster){
    // Only an explicit `poster_path: null` is TMDB saying there is no poster. A missing key, an empty or malformed value is an incomplete answer: retryable, never remembered (ADR 0179 decision 1).
    if(Object.prototype.hasOwnProperty.call(detail.movie,'poster_path')&&detail.movie.poster_path===null){outcomes.push({id:row.id,tmdbId,...shown,outcome:'no_poster_on_tmdb'});continue;}
    outcomes.push({id:row.id,tmdbId,...shown,outcome:'tmdb_failed',error:'TMDB detail has no valid poster_path field'});continue;
   }
   found.push({id:row.id,tmdbId,poster});outcomes.push({id:row.id,tmdbId,...shown,outcome:'pending',poster});
  }
  if(recheckSlots){
   const byId=new Map(outcomes.map(item=>[item.id,item]));
   outcomes.length=0;
   for(const slot of recheckSlots)outcomes.push(typeof slot==='string'?byId.get(slot):slot);
  }
  // Generation copy first, then the live catalog. A stop before either write leaves both unwritten; a stop between them leaves
  // the generation copy written and the live catalog not, which the response reports per copy and per record.
  const writes=[];
  if(found.length){
   const guard=()=>catalogPosterGuard(env,programmeRunId,lease);
   let stopped=null;
   if(posterD1)writes.push(await catalogPosterApplyD1(env,found,programmeRunId,guard));
   else for(const key of programmeRunId?[epgGenerationKey(programmeRunId,'discovered-films.json'),'epg/discovered-films.json']:['epg/discovered-films.json']){
    if(stopped){writes.push({key,written:false,reason:stopped,status:Object.fromEntries(found.map(row=>[row.id,stopped]))});continue;}
    const result=await catalogPosterApply(env,key,found,guard);writes.push(result);
    if(result.reason==='generation_changed'||result.reason==='lease_lost')stopped=result.reason;
   }
  }
  // A D1 batch that failed without a fence refusal is uncertain: stop before judging outcomes or saving remembered answers, and say so.
  if(writes.some(write=>write.reason==='write_uncertain'))return json({...summary,dryRun:false,enabled:true,error:'Poster write outcome unknown',storageUnavailable:true,writeUncertain:true,retryable:found.map(row=>row.id)},503);
  for(const item of outcomes)if(item.outcome==='pending'){const result=catalogPosterOutcome(item.id,writes);item.outcome=result.outcome;if(result.writtenTo.length)item.writtenTo=result.writtenTo;if(result.outcome!=='hydrated'&&!result.writtenTo.length)delete item.poster;}
  // Remember only answers this call actually got from TMDB. A failed write is reported on the outcome and is not treated as stored.
  const additions=new Map();
  for(const item of outcomes){
   if(item.outcome!=='no_poster_on_tmdb'&&item.outcome!=='tmdb_id_mismatch')continue;
   const id=String(item.tmdbId);
   if(CATALOG_POSTER_TMDB_ID.test(id))additions.set(id,item.outcome);
  }
  const stillMissing=new Set(counts.verified.map(row=>String(row.film.tmdbId)));
  for(const item of outcomes)if(item.outcome==='hydrated'||item.outcome==='already_present')stillMissing.delete(String(item.tmdbId));
  const negativeResult=additions.size||catalogPosterNegativesStale(negatives.entries,stillMissing)
   ?await catalogPosterNegativesSave(env,negatives,additions,stillMissing,()=>catalogPosterGuard(env,programmeRunId,lease))
   :{durable:true,unsaved:[],reason:null,written:false};
  for(const item of outcomes)if(item.outcome==='no_poster_on_tmdb'||item.outcome==='tmdb_id_mismatch')item.negativeSaved=CATALOG_POSTER_TMDB_ID.test(String(item.tmdbId))&&negativeResult.durable&&!negativeResult.unsaved.includes(String(item.tmdbId));
  // Completion invariant: the cursor walks the actionable queue, which already excludes remembered answers. Following
  // `nextCursor` from no cursor until `done` settles that queue, not every verified record without a poster. `done` is true
  // only when this batch reached the end of that queue and every outcome in it is terminal. A recheck is not a sweep: its
  // cursor stays null. An empty actionable queue is `done` and still reports the remembered counts above.
  const recheckMode=!!recheckIds;
  const firstOpen=outcomes.findIndex(item=>!CATALOG_POSTER_TERMINAL.has(item.outcome));
  const settled=firstOpen<0?batch.length:firstOpen;
  const done=recheckMode?firstOpen<0:batch.length===queue.length&&firstOpen<0;
  // `null` is reserved for completion; a sweep that has to restart from the first record gets the empty cursor instead.
  const nextCursor=recheckMode?null:done?null:settled>0?batch[settled-1].id:(cursor||'');
  const generationChanged=writes.some(write=>write.reason==='generation_changed')||negativeResult.reason==='generation_changed',leaseLost=writes.some(write=>write.reason==='lease_lost')||negativeResult.reason==='lease_lost';
  const negativeOutcomes=outcomes.filter(item=>item.outcome==='no_poster_on_tmdb'||item.outcome==='tmdb_id_mismatch');
  const payload={dryRun:false,enabled:true,...summary,recheck:recheckMode,requested:limit,processed:outcomes.filter(item=>item.outcome!=='not_attempted'&&item.outcome!=='not_eligible').length,hydrated:outcomes.filter(item=>item.outcome==='hydrated').length,outcomes,
   negatives:{persisted:negativeResult.durable&&negativeOutcomes.every(item=>item.negativeSaved===true),reason:negativeResult.reason,written:negativeResult.written},
   writes:writes.map(write=>({key:write.key,written:write.written,reason:write.reason,records:Object.values(write.status).filter(state=>state==='written').length})),
   retryable:outcomes.filter(item=>!CATALOG_POSTER_TERMINAL.has(item.outcome)).map(item=>item.id),generationChanged,leaseLost,retryAt,...(retryCooldown?{cooldown:true}:{}),done,nextCursor,remainingAfterCursor:recheckMode?0:Math.max(0,queue.length-settled)};
  if(leaseLost)return json({...payload,error:'Resolver lease lost; see writes for the copies already written'},409);
  return json(payload);
 }finally{await releaseDiscoveryLease(env,lease);}
}
// ADR 0142 decision 3: Discovery never rewrites the published programme. A verified decision is turned into rows of `published_epg_show` by
// DiscoveryAuthority.assignObservationSlots, one guarded insert per eligible slot, and never moves the published generation.
// The durations a verification may anchor: each is scored and gated ALONE, with the TMDB detail already in hand. The accumulated durations of an
// observation are observed, not verified, so only a duration that the scorer and the detail gate both accept as the sole duration evidence enters the anchor.
function verifiedAnchor(env,source,candidate,candidates,observation,movie,decisions,films,now,aliasIndex,namesakes=null){
 const wholeMinutes=value=>{const number=Number(value);return Number.isFinite(number)&&number>0?Math.round(number):null;};
 const durations=[...new Set([...(candidate.durations||[]),candidate.duration].map(wholeMinutes).filter(value=>value!=null))].sort((a,b)=>a-b);
 const anchor=[];
 for(const duration of durations){
  const alone={...candidate,duration,durations:[duration]};
  const rescored=scoreFilmResolution({observation:{...observation,duration,durations:[duration]},candidates});
  if(rescored.status!=='accepted'||String(rescored.acceptedTmdbId)!==String(movie.id))continue;
  const gate=gateScoredCandidate(env,source,alone,rescored,decisions,films,now,{tmdbDetail:tmdbDetailFromMovie(movie),competitors:detailCompetitors(aliasIndex,alone,rescored.acceptedTmdbId,structuralCompetitorForms(rescored)),namesakes});
  if(gate.outcome==='detail_verified')anchor.push(duration);
 }
 return anchor;
}
// ADR 0142 decision 15: only the R2-authority fallback of the old attach stays. Under D1 authority the guarded slot insert after the decision owns the showing and nothing
// here writes the programme document or moves the published generation.
async function attachWatchlistShowing(env,seenRunId,filmId,candidate,fence=null){
 if(!await publishedGenerationMatches(env,seenRunId))return false;
 if((await publishedPointer(env))?.authority==='d1')return true;
 const pinned=await pinEpg(env);
 if(pinned.epgPin?.programmeRunId&&seenRunId&&pinned.epgPin.programmeRunId!==seenRunId)return false;
 const report=await loadJSON(pinned,'programme.json');
 if(!report?.films||(report.runId&&seenRunId&&report.runId!==seenRunId))return false;
 const index=report.films.findIndex(film=>String(film.id)===String(filmId));
 if(index<0)return false;
 const current=report.films[index],next=touchCanonicalFilm(current,candidate,seenRunId,true,true);
 next.title=current.title;
 if(!Object.hasOwn(current,'canonicalIdentity'))delete next.canonicalIdentity;
 report.films[index]=next;
 const pointer=await publishedPointer(env);
 if(pointer?.phase==='published'&&seenRunId&&pointer.programmeRunId!==seenRunId)return false;
 if(pointer?.phase==='published'&&pointer.programmeRunId===seenRunId){
  if(fence)await fence();
  await saveJSON(env,epgGenerationKey(seenRunId,'programme.json'),report);
  const again=await publishedPointer(env);
  if(again?.programmeRunId!==seenRunId||pointer.etag&&again.etag!==pointer.etag)return false;
  return true;
 }
 if(fence)await fence();await saveJSON(env,'programme.json',report);return true;
}
async function resolveDiscoveryBatch(env,report,limit=24){
 if(!env.TMDB_API_READ_ACCESS_TOKEN)return {stage:'missing_secret',checked:0,remaining:null};
 const lease=await acquireDiscoveryLease(env);if(!lease)return {stage:'busy',checked:0,remaining:null};
 try{return await resolveDiscoveryChunk(env,report,limit,lease);}finally{await releaseDiscoveryLease(env,lease);}
}
// `checkpoint`, when given, is called with the chunk's summary immediately after the hop-marked final status is
// saved and before any trailing write (score preview), so that the continuation checkpoint is the
// very next durable write after the status; see advanceDiscovery.
// A ledger above the in-memory cap is a cursor, not an array. One page is resident at a time, and only the
// next `limit` actionable observations are kept for the TMDB calls.
async function resolvePagedDiscoveryChunk(env,report,limit,lease,checkpoint,source,startedAt,hopId,fence,pinned,entryAt=null,chunkBudgetMs=PAGED_CHUNK_BUDGET_MS){
 const writeAvailability=pinned?.epgPin?.authority!=='d1';
 const last=await loadJSON(env,'epg/discovery-status.json');
 const t0=Date.parse(startedAt)||Date.now();
 const candidateDeadline=t0+chunkBudgetMs-PAGED_COMMIT_RESERVE_MS,walkDeadline=candidateDeadline-PAGED_MIN_REQUEST_MS;
 if(last?.retryAt&&Date.parse(last.retryAt)>Date.now()){
  const owed=last.receiptAfter&&typeof last.receiptAfter==='object'&&Number.isInteger(last.receiptAfter.version)&&last.programmeRunId===source.programmeRunId;
  if(!owed)return {...last,stage:'backoff',checked:0};
  let receiptResume=last.receiptAfter;
  if(lease?.id&&typeof WatchlistDiscoveryAck!=='undefined'&&typeof WatchlistDiscoveryAck.recordPendingReceipts==='function'){
   try{
    const recorded=await WatchlistDiscoveryAck.recordPendingReceipts(env,{leaseId:lease.id,programmeGeneration:source.programmeRunId,afterVersion:receiptResume.version,afterKind:typeof receiptResume.kind==='string'?receiptResume.kind:'',afterLid:typeof receiptResume.lid==='string'?receiptResume.lid:'',shouldStop:()=>Date.now()>=walkDeadline});
    const safe=recorded?.resumeAfter&&typeof recorded.resumeAfter==='object'&&Number.isInteger(recorded.resumeAfter.version)?recorded.resumeAfter:null;
    receiptResume=recorded?.ok===false?(safe||receiptResume):safe;
   }catch{}
  }
  if(lease?.id&&typeof WatchlistDiscoverySettle!=='undefined'){
   const settleStop=()=>Date.now()>=walkDeadline;
   const normalize=text=>epgTitleParts(text).normalizedTitle;
   const binding=typeof AvailabilityBinding!=='undefined'?AvailabilityBinding:null;
   const candidatesFor=typeof WatchlistDiscoveryCoverage!=='undefined'?filmId=>WatchlistDiscoveryCoverage.lookupCoverage(env,{filmId,programmeGeneration:source.programmeRunId,normalize,shouldStop:settleStop,binding}):null;
   try{await WatchlistDiscoverySettle.settleReadyReceipts(env,{leaseId:lease.id,programmeGeneration:source.programmeRunId,candidatesFor,shouldStop:settleStop,binding,assign:(key,filmId)=>DiscoveryAuthority.assignObservationSlots(env,{observationKey:key,programmeRunId:source.programmeRunId,expectedFilmId:filmId,shouldStop:settleStop},{lease})});}catch{}
  }
  const finishedAt=new Date().toISOString();
  const summary={...last,schemaVersion:2,stage:receiptResume?'partial':'backoff',startedAt,finishedAt,at:finishedAt,hopId,checked:0,screenedOut:0,reused:0,touched:0,tmdbCalls:0,added:0,receiptAfter:receiptResume,programmeRunId:source.programmeRunId??last.programmeRunId??null};
  if(typeof fence==='function')await fence();
  try{
   await saveJSON(env,'epg/discovery-status.json',summary);
   if(checkpoint)await checkpoint(summary);
  }catch(e){
   if(e&&typeof e==='object'&&e.code==='discovery_fence'&&!e.chunkSummary){try{Object.defineProperty(e,'chunkSummary',{value:{checked:0,screenedOut:0,reused:0,touched:0,tmdbCalls:0,added:0},enumerable:false,writable:true,configurable:true});}catch{}}
   throw e;
  }
  return summary;
 }
 // The D1 lease lives 90 s and cannot be renewed once it has expired, so the chunk renews it on every long phase
 // boundary instead of only before its final write. `timings` is the chunk's own wall clock: it is the evidence a
 // later reader needs to tell a slow read from a lost lease or a client that went away.
 const timings={preChunkMs:Number.isFinite(entryAt)?Math.max(0,t0-entryAt):null,walkMs:null,pages:0,concurrency:PAGED_WALK_CONCURRENCY,renewals:0,firstRenewMs:null,cheapMs:null,tmdbMs:null,writeMaxMs:null,preCommitMs:null,statusMs:null,replayMs:null,checkpointMs:null,totalMs:null};
 // Three deadlines inside the budget. No unit of work (a cheap-pass write, a TMDB request, a candidate) starts after
 // `candidateDeadline`; no durable write other than the final status and checkpoint starts after `persistLimit`; the
 // last PAGED_CHECKPOINT_RESERVE_MS are the final renewal, status and checkpoint. A D1 write batch cannot be pre-empted, so
 // each unit is also started only if the slowest write batch seen so far still fits before its deadline.
 let writeCostMs=0;
 const timedWrite=async write=>{const began=Date.now();try{return await write();}finally{writeCostMs=Math.max(writeCostMs,Date.now()-began);}};
 // A cheap group can be several D1 batches in one timedWrite; using that whole duration for every remaining
 // checkpoint write (and for TMDB start) is what starved candidates on 16 Nov 2026. Estimates cap at 3 s/write.
 const cappedWriteMs=()=>Math.min(writeCostMs||PAGED_DEFAULT_WRITE_MS,3000);
 const writeEstimate=count=>cappedWriteMs()*count;
 // In-flight unit plus status and checkpoint, capped so a multi-batch cheap group cannot reserve 36 s.
 const persistLimit=()=>t0+chunkBudgetMs-Math.max(PAGED_COMMIT_RESERVE_MS,Math.min(15000,3*(writeCostMs||PAGED_DEFAULT_WRITE_MS)));
 const candidateHeadroom=()=>PAGED_MIN_REQUEST_MS+writeEstimate(2);
 // AIR-374 P3c: the time the canonical Film admission may use inside this chunk: the persist limit minus the cost of three writes (one admission unit is several round trips), so a unit never starts when it could not finish before the checkpoint reserve.
 const canonicalLimit=()=>persistLimit()-writeEstimate(3);
 const lost=(e,failedAt)=>{if(e?.name==='LeaseLostError')e.timings??={...timings,sinceStartMs:Date.now()-t0,failedAt};return e;};
 // AIR-881: what the Workflow's D1 meter counted inside each named phase and each preflight operation of this chunk: prepared statements, standalone executed requests and batch calls, as separate numbers (a batch is one
 // D1 query, however many statements it holds). Read from the metered env when there is one; a missing meter records nothing. `op` names one preflight operation (select, catalog, hydrate); `size` is its bounded input, when known.
 const phaseUsage={},opUsage={};
 const meterNow=()=>{try{const meter=env&&env.discoveryStatementMeter;return meter&&Number.isFinite(meter.statements)?{prepares:meter.statements,requests:Number.isFinite(meter.requests)?meter.requests:0,batches:Number.isFinite(meter.batches)?meter.batches:0,uncounted:Number.isFinite(meter.uncounted)?meter.uncounted:0}:null;}catch{return null;}};
 // A partial count must not look complete: once any statement could not be instrumented, a row's `requests` is null (unknown) and stays null.
 const addUsage=(into,name,before,after)=>{const row=into[name]||(into[name]={prepares:0,requests:0,batches:0});row.prepares+=Math.max(0,after.prepares-before.prepares);row.batches+=Math.max(0,after.batches-before.batches);row.requests=row.requests===null||after.uncounted>0?null:row.requests+Math.max(0,after.requests-before.requests);};
 const inPhase=async (name,fn,op=null,size=null)=>{
  const before=meterNow();
  try{return await fn();}
  catch(e){
   if(e&&typeof e==='object'){
    if(!e.failedAt)e.failedAt=name;
    if(op&&!e.failedOp){e.failedOp=op;e.failedOpSize=Number.isInteger(size)&&size>=0?size:null;}
    if(!e.phaseUsage){e.phaseUsage=phaseUsage;e.opUsage=opUsage;}
   }
   throw e;
  }
  finally{const after=meterNow();if(before&&after){addUsage(phaseUsage,name,before,after);if(op)addUsage(opUsage,op,before,after);}}
 };
 const heartbeat=async()=>{
  if(!lease||lease.expiresAt-Date.now()>DISCOVERY_LEASE_RENEW_MARGIN_MS)return;
  try{await fence();}catch(e){throw lost(e,'heartbeat');}
  timings.renewals++;if(timings.firstRenewMs==null)timings.firstRenewMs=Date.now()-t0;
 };
 // A D1 write that fails its fence is either a lost lease (the renewal throws) or a generation that moved under it.
 // AIR-534: a discovery_fence is a CAS collision (the hourly reporting write bumps discovery_authority.generation) as often as a real generation switch. The rolled-back batch is retried a bounded
 // number of times while the published run is still this chunk's run; only a real switch, a gate that is no longer ready for this run, or exhausted retries return null.
 let generationCollision=false;
 const guarded=async write=>{
  for(let attempt=0;;attempt++){
   try{return await write();}
   catch(e){
    if(e?.code!=='discovery_fence')throw e;
    try{await fence();}catch(le){throw lost(le,'write');}
    const sameRun=!source.programmeRunId||(await publishedGenerationMatches(env,source.programmeRunId)&&await authorityStillOwnsRun(env,source.programmeRunId));
    if(!sameRun)return null;
    if(attempt>=DISCOVERY_FENCE_COLLISION_RETRIES){generationCollision=true;return null;}
    timings.fenceRetries=(timings.fenceRetries||0)+1;
   }
  }
 };
 // ADR 0232 (AIR-743): the lawful owner of this generation records a pending receipt for every captured Watchlist change that has none. Best effort and bounded; capture off or absent acknowledgement objects do nothing, and a refusal never fails the chunk. Settlement itself runs after the replay slice, so this recording does not spend that slice.
 const receiptSameRun=!!last?.programmeRunId&&last.programmeRunId===source.programmeRunId;
 const storedReceipt=receiptSameRun&&last?.receiptAfter&&typeof last.receiptAfter==='object'&&Number.isInteger(last.receiptAfter.version)?last.receiptAfter:null;
 let receiptResume=storedReceipt;
 if(source.programmeRunId&&lease?.id&&typeof WatchlistDiscoveryAck!=='undefined'&&typeof WatchlistDiscoveryAck.recordPendingReceipts==='function'){
  try{
   const recorded=await WatchlistDiscoveryAck.recordPendingReceipts(env,{leaseId:lease.id,programmeGeneration:source.programmeRunId,afterVersion:storedReceipt?storedReceipt.version:null,afterKind:typeof storedReceipt?.kind==='string'?storedReceipt.kind:'',afterLid:typeof storedReceipt?.lid==='string'?storedReceipt.lid:'',shouldStop:()=>Date.now()>=walkDeadline});
   const safe=recorded?.resumeAfter&&typeof recorded.resumeAfter==='object'&&Number.isInteger(recorded.resumeAfter.version)?recorded.resumeAfter:null;
   receiptResume=recorded?.ok===false?(safe||storedReceipt):safe;
  }catch{}
 }
 const selectAfter=typeof last?.selectAfter==='string'?last.selectAfter:'';
 const touchAfter=typeof last?.touchAfter==='string'?last.touchAfter:'';
 const screenAfter=typeof last?.screenAfter==='string'?last.screenAfter:'';
 const sameRun=!!last?.programmeRunId&&last.programmeRunId===source.programmeRunId;
 const replayAfter=sameRun&&typeof last?.replayAfter==='string'?last.replayAfter:'';
 const replayLapAt=sameRun&&typeof last?.replayLapAt==='string'&&Number.isFinite(Date.parse(last.replayLapAt))?last.replayLapAt:null;
 const replayResting=!replayAfter&&!!replayLapAt&&Date.now()-Date.parse(replayLapAt)<PAGED_REPLAY_RELAP_MS;
 // AIR-503: the legacy alias cohort has its own cursor and lap clock, independent of the touch and replay pages.
 const legacyAfter=sameRun&&typeof last?.legacyAfter==='string'?last.legacyAfter:'';
 const legacyLapAt=sameRun&&typeof last?.legacyLapAt==='string'&&Number.isFinite(Date.parse(last.legacyLapAt))?last.legacyLapAt:null;
 const legacyResting=!legacyAfter&&!!legacyLapAt&&Date.now()-Date.parse(legacyLapAt)<PAGED_LEGACY_RELAP_MS;
 const legacyTotals=sameRun&&last?.legacyRevalidation?.totals&&typeof last.legacyRevalidation.totals==='object'?last.legacyRevalidation.totals:{};
 const watchlist=report.films||[],knownTmdb=new Map(watchlist.filter(f=>f.tmdbId).map(f=>[String(f.tmdbId),String(f.id)])),aliasIndex=new Map();
 const indexFilm=film=>{if(!film?.tmdbId)return;for(const alias of new Set([film.title,film.original,...(film.aliases||[])])){const key=epgTitleParts(alias).normalizedTitle;if(!key)continue;const entries=aliasIndex.get(key)||new Map();entries.set(String(film.tmdbId),film);aliasIndex.set(key,entries);}};
 const cheap={decisions:new Map(),decisionTotal:0,films:new Set(),before:new Map()};
 const pending=[],decisions={};
 let error=null,retryAt=null;
 // AIR-523: restore the assigned rows of the published generation before the ledger walk. Only verified observations that still have a free slot are read,
 // a page at a time with set reads and fenced insert batches; the guarded per-slot statement of ADR 0142 decision 4 is unchanged. Time-boxed; the cursor wraps.
 const replayStarted=Date.now();
 // AIR-1005: the pace of the replay and of the binder. Both stop at the slice or at the page cap; the first page of each answers only to the chunk's persist deadline, so a chunk that reaches it moves the cursor
 // however slow a round trip is. The lease is renewed between pages and between write batches.
 const lapSliceMs=Math.round(chunkBudgetMs*PAGED_REPLAY_SHARE);
 const lapPace={maxPages:PAGED_REPLAY_PAGES,shouldStop:()=>Date.now()+cappedWriteMs()>=t0+lapSliceMs,firstPageStop:()=>Date.now()+cappedWriteMs()>=persistLimit(),beforePage:heartbeat,beforeBatch:heartbeat,timedCommit:timedWrite};
 let replayRun={observations:0,pages:0,complete:true,after:replayAfter,outcomes:{assigned:0,present:0,evidence_drift:0,film_absent:0,guard_skipped:0},refused:false};
 if(source.programmeRunId&&!replayResting){
  const result=await inPhase('replay_assignment',()=>guarded(()=>DiscoveryAuthority.replayUnassignedSlots(env,{programmeRunId:source.programmeRunId,after:replayAfter,...lapPace},{lease})));
  if(result)replayRun=result;else{replayRun={...replayRun,complete:false,refused:true};}
 }else if(replayResting)replayRun={...replayRun,skipped:true};
 // AIR-976 (ADR 0267 decision 2): the first actual replay lap of the pinned run ends the Finds carry-over. The durable write-once mark is written here, under the lease and the fences of this chunk,
 // only for a lap that really ran (not a resting slice, not a stale or refused one). A lap may span chunks, so `complete` is the end of the key space. An absent column writes nothing. A failed write fails the chunk like any other fenced write; the next lap marks the run.
 if(source.programmeRunId&&typeof DiscoveryAuthority.replayLapEnded==='function'&&DiscoveryAuthority.replayLapEnded(replayRun)&&typeof DiscoveryAuthority.markRunReplayed==='function'){
  await inPhase('replay_mark',()=>guarded(()=>DiscoveryAuthority.markRunReplayed(env,{programmeRunId:source.programmeRunId},{lease})));
 }
 // AIR-848 (ADR 0248 decision 5): the NULL-to-survivor binder shares this cheap pass, the pinned run and the replay time slice. Inert (no field in the summary, nothing written) unless the typed columns are present and
 // the binding module is in scope. It has its own keyset cursor and lap clock; it never reassigns, unbinds, schedules or creates a Film.
 const bindAfter=sameRun&&typeof last?.bindAfter==='string'?last.bindAfter:'';
 const bindLapAt=sameRun&&typeof last?.bindLapAt==='string'&&Number.isFinite(Date.parse(last.bindLapAt))?last.bindLapAt:null;
 const bindResting=!bindAfter&&!!bindLapAt&&Date.now()-Date.parse(bindLapAt)<PAGED_REPLAY_RELAP_MS;
 let bindRun=null;
 if(source.programmeRunId&&!bindResting&&typeof DiscoveryAuthority.bindUnattachedRows==='function'){
  const out=await inPhase('availability_binding',()=>guarded(()=>DiscoveryAuthority.bindUnattachedRows(env,{programmeRunId:source.programmeRunId,after:bindAfter,...lapPace},{lease})));
  if(out&&!out.inert)bindRun=out;
 }
 // AIR-1005: a lap of the pinned run that has not reached its end is unfinished work of this series, as an unfinished legacy lap is (`legacyPending`). Only the lap counts: a finished or resting lap, an inert binder
 // and the rows the resolver cannot attach leave nothing pending. `advanced` is what this chunk did for the lap: wrote rows, moved the cursor or ended the lap.
 const lapOf=(run,from,wrote)=>({state:run.skipped?'resting':run.stale?'stale':run.refused?'refused':run.complete?'complete':'unfinished',pages:run.pages,discarded:run.discarded||0,stop:run.stopReason||null,advanced:!run.skipped&&!run.stale&&!run.refused&&(run.complete===true||wrote>0||(run.after||'')!==from)});
 const laps=source.programmeRunId?{sliceMs:lapSliceMs,replay:lapOf(replayRun,replayAfter,replayRun.outcomes.assigned),...(bindRun?{binder:lapOf(bindRun,bindAfter,bindRun.written)}:{})}:null;
 const openLaps=laps?[laps.replay,laps.binder].filter(lap=>lap&&(lap.state==='unfinished'||lap.state==='refused')):[];
 const lapPending=openLaps.length>0,lapAdvanced=openLaps.some(lap=>lap.advanced);
 const nextBindLapAt=bindRun&&bindRun.complete===true&&!bindRun.stale?new Date().toISOString():bindLapAt;
 // The binder's cursor and lap clock live with the run: a chunk that skips the binder (the lap rests) or whose guarded call was refused carries the stored values forward unchanged (they reset on a new run by `sameRun`), so the next chunk neither starts a lap early nor loses its place.
 const bindState=source.programmeRunId?(bindRun?{after:bindRun.after||'',lapAt:nextBindLapAt}:(bindAfter||bindLapAt?{after:bindAfter,lapAt:bindLapAt}:null)):null;
 // ADR 0232 decisions 4 to 7: due receipts are settled after the replay slice, at most five, ready first. The lookup and the guarded assignment stop on the chunk's persist deadline and renew the lease between units. A stop leaves the receipt pending and does not move the replay cursor. Nothing is inferred from an empty lookup. Never fails the chunk.
 if(source.programmeRunId&&lease?.id&&typeof WatchlistDiscoverySettle!=='undefined'){
  const settleStop=()=>Date.now()+cappedWriteMs()>=persistLimit();
  const normalize=text=>epgTitleParts(text).normalizedTitle;
  const binding=typeof AvailabilityBinding!=='undefined'?AvailabilityBinding:null;
  const candidatesFor=typeof WatchlistDiscoveryCoverage!=='undefined'?filmId=>WatchlistDiscoveryCoverage.lookupCoverage(env,{filmId,programmeGeneration:source.programmeRunId,normalize,shouldStop:settleStop,binding}):null;
  try{await inPhase('watchlist_settlement',()=>WatchlistDiscoverySettle.settleReadyReceipts(env,{leaseId:lease.id,programmeGeneration:source.programmeRunId,candidatesFor,shouldStop:settleStop,beforeUnit:heartbeat,timedCommit:timedWrite,binding,assign:(key,filmId)=>DiscoveryAuthority.assignObservationSlots(env,{observationKey:key,programmeRunId:source.programmeRunId,expectedFilmId:filmId,shouldStop:settleStop,beforeBatch:heartbeat,timedCommit:timedWrite},{lease})}));}catch{}
 }
 const nextReplayLapAt=!replayRun.skipped&&source.programmeRunId&&replayRun.complete===true&&!replayRun.stale&&!replayRun.refused?new Date().toISOString():replayLapAt;
 timings.replayMs=Date.now()-replayStarted;
 // AIR-535: measured, per generation, carried in the status; nothing here is an estimate. The clock is the generation-matched completion receipt of `sync.json` (the contract of
 // `epgPublicationState`), NOT `published_epg_generation.published_at`, which is the scan time (82 minutes earlier on 18 Nov). Without that receipt (run in flight, another run,
 // an unreadable record) the clock is null and no interval is derived. An interval is never clamped: a negative one (replay before completion) is data.
 const priorStats=sameRun&&last?.replayStats&&last.replayStats.programmeRunId===source.programmeRunId?last.replayStats:null;
 let completion=priorStats?.epgCompletedAt?{at:priorStats.epgCompletedAt,recovered:!!priorStats.epgCompletionRecovered}:null;
 if(!completion&&source.programmeRunId){try{completion=epgCompletionOf(await loadJSON(env,'sync.json'),source.programmeRunId);}catch{completion=null;}}
 const nowIso=new Date().toISOString(),sinceCompleted=at=>completion&&at?Date.parse(at)-Date.parse(completion.at):null;
 // One count statement per replaying chunk, only when the replay slice left room for it; a resting chunk carries the previous reading.
 const coverageFits=()=>Date.now()+cappedWriteMs()<persistLimit();
 const coverageNow=source.programmeRunId&&!replayRun.skipped&&coverageFits()?await DiscoveryAuthority.replayCoverage(env,source.programmeRunId):null;
 const coverage=coverageNow?{...coverageNow,measuredAt:nowIso,basis:'verified_slots_upper_bound'}:priorStats?.coverage||null;
 const milestones={...(priorStats?.coverageMilestones||{})};
 if(coverageNow&&coverageNow.verifiedSlots>0)for(const [name,share] of [['t50',0.5],['t90',0.9],['t95',0.95],['t99',0.99]])if(!milestones[name]&&coverageNow.assigned>=Math.ceil(coverageNow.verifiedSlots*share))milestones[name]={at:nowIso,sinceCompletedMs:sinceCompleted(nowIso)};
 const chunkAssigned=replayRun.outcomes.assigned,firstAssignedAt=priorStats?.firstAssignedAt||(chunkAssigned>0?nowIso:null);
 // A hop retried after its status was saved but before its checkpoint reads this status as prior; counting its own hopId twice would inflate `chunks`.
 const sameHop=!!priorStats&&priorStats.lastHopId===hopId;
 const lapNow=nextReplayLapAt&&nextReplayLapAt!==replayLapAt?nextReplayLapAt:null;
 const replayStats=source.programmeRunId?{programmeRunId:source.programmeRunId,epgCompletedAt:completion?.at||null,epgCompletionRecovered:completion?!!completion.recovered:null,clock:completion?'sync_completion_receipt':null,lastHopId:hopId,firstReplayChunkAt:priorStats?.firstReplayChunkAt||(replayRun.skipped?null:startedAt),firstAssignedAt,firstAssignedSinceCompletedMs:firstAssignedAt?(priorStats?.firstAssignedSinceCompletedMs??sinceCompleted(firstAssignedAt)):null,chunks:(priorStats?.chunks||0)+(replayRun.skipped||sameHop?0:1),coverage,coverageMilestones:milestones,lapCompletedAt:lapNow||priorStats?.lapCompletedAt||null,lapCompletedSinceCompletedMs:lapNow?sinceCompleted(lapNow):priorStats?.lapCompletedSinceCompletedMs??null}:null;
 const walkStarted=Date.now();
 const selected=await inPhase('preflight',()=>DiscoveryAuthority.selectActionableObservations(env,{after:selectAfter,touchAfter,screenAfter,screenLimit:PAGED_CHEAP_DECISIONS,now:Date.now(),pageSize:Math.max(limit,DiscoveryAuthority.SELECT_PAGE),touchLimit:PAGED_CHEAP_FILMS,shouldStop:()=>Date.now()>=walkDeadline,beforeQuery:heartbeat}),'select',Math.max(limit,DiscoveryAuthority.SELECT_PAGE));
 timings.walkMs=Date.now()-walkStarted;timings.pages=selected.queries;timings.concurrency=1;
 const maxPage=selected.items.length;
 const walkComplete=selected.complete===true||selected.items.length>0;
 if(!selected.items.length&&selected.remaining>0&&!walkComplete){error='wall_budget';retryAt=new Date(Date.now()+PAGED_BUDGET_BACKOFF_MS).toISOString();}
 const films=(await inPhase('preflight',()=>loadJSON(pinned,'epg/discovered-films.json',{project:catalogIndexProjection,fields:CATALOG_INDEX_FIELDS}),'catalog'))||{};   // 'catalog' is the whole-catalog read: unscoped, one statement, no input size
 const hydrate=keys=>inPhase('preflight',()=>hydrateCatalogFilms(env,films,keys,lease),'hydrate',new Set((keys||[]).map(String)).size);
 for(const film of [...Object.values(films),...watchlist])indexFilm(film);
 const nowSelect=Date.now();
 // AIR-746: the cheap pass reads a Film in full only to touch it: a verified decision, stored or just confirmed by an alias, on a hot candidate. The candidates the chunk will score are matched against
 // the alias index by title first, and the Films that match are what the admission gate reads next; one by-id read covers both. A Film the search finds later is read when it is found.
 await hydrate([
  ...[...selected.items,...selected.touches].filter(row=>candidateIsHot(row.candidate,nowSelect)).flatMap(row=>[row.decision?.status==='verified'?row.decision.tmdbId:null,row.candidate.confirmedTmdbId]),
  ...selected.items.flatMap(row=>[...(aliasIndex.get(row.candidate.normalizedTitle)?.keys()||[])]),   // `flatMap` flattens arrays, not iterators
 ].filter(id=>id!=null&&id!=='').map(id=>'tmdb_'+id));
 // ADR 0301: stuck observations (terminal, backoff or outside the current window) are never selected for TMDB, so a keyset page of
 // title-matching unresolved rows gets its exclusion here. It only ever stores `excluded_nonfilm`.
 for(const row of selected.screens||[]){
  const candidate=row.candidate,stored=row.decision||null,reason=screenedNonfilmReason(candidate,stored);
  if(!reason||cheap.decisions.has(candidate.key))continue;
  decisions[candidate.key]=stored;cheap.decisionTotal++;
  if(cheap.decisions.size<PAGED_CHEAP_DECISIONS)cheap.decisions.set(candidate.key,{previous:stored,next:{...ownerMarkerCarry(stored),status:'excluded_nonfilm',reason,checkedAt:startedAt},kind:'screened'});
 }
 for(const row of [...selected.items,...selected.touches]){
  const candidate=row.candidate,stored=row.decision||null;
  if(cheap.decisions.get(candidate.key)?.kind==='screened'){decisions[candidate.key]=cheap.decisions.get(candidate.key).next;continue;}
  decisions[candidate.key]=stored;
  let decision=stored;
  const reason=screenedNonfilmReason(candidate,stored);
  if(reason){
   if(stored?.status!=='excluded_nonfilm'){decision={...ownerMarkerCarry(stored),status:'excluded_nonfilm',reason,checkedAt:startedAt};cheap.decisionTotal++;if(cheap.decisions.size<PAGED_CHEAP_DECISIONS)cheap.decisions.set(candidate.key,{previous:stored??null,next:decision,kind:'screened'});}
  }else{
   if(candidate.confirmedTmdbId&&(!stored||stored.status==='excluded_nonfilm')&&!ownerRejected(stored,candidate.confirmedTmdbId)&&!(ownerPolicyExcludedTmdb(candidate.confirmedTmdbId)&&!films['tmdb_'+candidate.confirmedTmdbId])){
    decision={...fenceCarry(stored),status:'verified',filmId:knownTmdb.get(candidate.confirmedTmdbId)||'tmdb_'+candidate.confirmedTmdbId,tmdbId:candidate.confirmedTmdbId,identitySource:'known_epg_alias',checkedAt:startedAt};
    cheap.decisionTotal++;if(cheap.decisions.size<PAGED_CHEAP_DECISIONS)cheap.decisions.set(candidate.key,{previous:stored??null,next:decision,kind:'alias'});
   }
   if(decision?.status==='verified'){
    const filmKey='tmdb_'+decision.tmdbId,film=films[filmKey];
    if(film&&candidateIsHot(candidate,nowSelect)){
     if(!cheap.before.has(filmKey))cheap.before.set(filmKey,JSON.stringify(film));
     films[filmKey]=touchCanonicalFilm(film,candidate,source.programmeRunId,writeAvailability,independentTitleEvidence(decision));
     cheap.films.add(filmKey);
    }
   }
  }
  if(!resolutionActionability(candidate,decision,nowSelect))continue;
  pending.push(candidate);
 }
 pending.sort((a,b)=>(candidateIsHot(b,nowSelect)?1:0)-(candidateIsHot(a,nowSelect)?1:0)||Number(!!b.year)-Number(!!a.year)||(Number(b.lastAiring)||0)-(Number(a.lastAiring)||0)||String(a.key).localeCompare(String(b.key)));
 const queued=new Set(pending.map(candidate=>candidate.key));
 if(pending.length>limit)pending.length=limit;
 // Cheap/replay must leave room for one TMDB start while unresolved candidates remain (AIR-492 cheap-starvation).
 // `writes` is this unit plus any still-pending cheap_pass status write before TMDB.
 const cheapWorkFits=(writes=1)=>{
  const nextMs=writeCostMs||PAGED_DEFAULT_WRITE_MS;
  if(Date.now()+nextMs>Math.min(candidateDeadline,persistLimit()))return false;
  if(!pending.length)return true;
  return Date.now()+nextMs*writes+candidateHeadroom()<=persistLimit();
 };
 let checked=0,added=0,tmdbCalls=0,screenedOut=0,knownAliases=0,touchedWritten=0,cheapRemaining=0,deferred=0;
 const starved=[];
 const deferredKeys=new Set();
 const programmeChanged=()=>generationCollision?({schemaVersion:2,stage:'partial',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched:touchedWritten,tmdbCalls,added,remaining:null,hotRemaining:null,error:null,retryAt:new Date(Date.now()+DISCOVERY_FENCE_COLLISION_DEFER_MS).toISOString(),at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,generationCollision:true,timings}):({schemaVersion:2,stage:'programme_changed',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched:touchedWritten,tmdbCalls,added,remaining:null,hotRemaining:null,error:null,retryAt:null,at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,currentProgrammeRunId:null,timings});
 // AIR-534: a collision that exhausted its retries in the batched replay defers the chunk (bounded backoff) instead of continuing as an ordinary chunk.
 if(generationCollision)return programmeChanged();
 // ADR 0142 decisions 4 and 5. Every assignment is a guarded insert behind the stored decision; the totals reach the chunk summary and the Discovery status.
 const assignment={assigned:replayRun.outcomes.assigned,present:0,evidence_drift:replayRun.outcomes.evidence_drift,slot_taken:0,film_absent:replayRun.outcomes.film_absent,stale_run:0,decision_changed:0,observation_inactive:0,slot_absent:0,refused:replayRun.refused?1:0,replayed:0,replayRemaining:0,bulkObservations:replayRun.observations,bulkPages:replayRun.pages,bulkGuardSkipped:replayRun.outcomes.guard_skipped,bulkComplete:replayRun.complete,bulkResting:!!replayRun.skipped};
 const candidateByKey=new Map(),driftSeen=new Map();
 // The drifted durations the batched replay met feed the revalidation exactly as the per-observation path did; only keys of this chunk's page are revalidated.
 for(const item of replayRun.drifts||[]){const entry=driftSeen.get(item.key)||{minutes:new Set()};entry.minutes.add(item.minutes);driftSeen.set(item.key,entry);}
 for(const row of [...selected.items,...selected.touches])candidateByKey.set(row.candidate.key,row.candidate);
 const assignSlots=async (key,phase)=>{
  await heartbeat();
  const result=await inPhase(phase,()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.assignObservationSlots(env,{observationKey:key,programmeRunId:source.programmeRunId},{lease}))));
  if(!result){assignment.refused++;return null;}
  for(const item of result.skipped)if(item.reason==='evidence_drift'&&Number.isFinite(item.minutes)){
   const entry=driftSeen.get(key)||{minutes:new Set()};entry.minutes.add(item.minutes);driftSeen.set(key,entry);
  }
  for(const [name,count] of Object.entries(result.outcomes))assignment[name]=(assignment[name]||0)+count;
  return result;
 };
 const cheapStarted=Date.now();
 // AIR-523: the batched replay above restores every verified observation with a free slot, so this loop only serves a decision this very chunk made verified.
 const freshlyVerified=new Set();
 if(selected.items.length||selected.touches.length||cheap.decisions.size){
  // Decisions first, then the touched Films, in small atomic groups. The clock is checked between groups, so a slow D1
  // stops the cheap pass with what is already written kept and the rest counted in `cheapRemaining`.
  const planned=[...cheap.decisions];
  const changedFilms=[...cheap.films].filter(key=>JSON.stringify(films[key])!==cheap.before.get(key));
  const filmBatch=changedFilms.slice(0,PAGED_CHEAP_FILMS);
  let decisionsAttempted=0,filmsAttempted=0;
  for(let index=0;index<planned.length;index+=PAGED_CHEAP_GROUP){
   if(!cheapWorkFits(2))break;
   const group=planned.slice(index,index+PAGED_CHEAP_GROUP);
   await heartbeat();
   const wrote=await inPhase('cheap_decision',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.writeDecisionDelta(env,Object.fromEntries(group.map(([key,item])=>[key,{previous:item.previous,next:item.next}])),{lease}))));
   if(!wrote)return programmeChanged();
   const done=new Set(wrote.written);
   // A key the chunk skipped belongs to another writer now (the owner, or a ledger that changed): it is not cheap work left.
   for(const [key,item] of group)if(done.has(key)){decisions[key]=item.next;if(item.kind==='screened')screenedOut++;else{knownAliases++;if(item.next?.status==='verified')freshlyVerified.add(key);}}
   decisionsAttempted+=group.length;
  }
  const perBatch=Math.max(1,Math.floor((DiscoveryAuthority.STATEMENT_CAP-2)/2));
  for(let index=0;index<filmBatch.length;index+=perBatch){
   if(!cheapWorkFits(2))break;
   const group=filmBatch.slice(index,index+perBatch);
   await heartbeat();
   const wrote=await inPhase('cheap_admission',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.upsertAdmissions(env,Object.fromEntries(group.map(key=>[key,films[key]])),{lease,canonicalDeadline:canonicalLimit()}))));
   if(!wrote)return programmeChanged();
   touchedWritten+=wrote.written.length;
   filmsAttempted+=group.length;
  }
  cheapRemaining=(cheap.decisionTotal-decisionsAttempted)+(changedFilms.length-filmsAttempted);
  // The status the interrupted-recovery gate reads as this hop's proof that its cheap pass ran.
  if(Date.now()+(writeCostMs||PAGED_DEFAULT_WRITE_MS)+(pending.length?candidateHeadroom():0)<=persistLimit()){
   await heartbeat();
   try{await fence();}catch(e){throw lost(e,'cheap_pass');}
   await timedWrite(()=>saveJSON(env,'epg/discovery-status.json',{schemaVersion:2,stage:'partial',startedAt,at:new Date().toISOString(),programmeRunId:source.programmeRunId||null,hopId,checked:screenedOut+knownAliases,screenedOut,reused:knownAliases,touched:touchedWritten,tmdbCalls:0,added:0,remaining:null,hotRemaining:null,error:null,retryAt:null,checkpoint:'cheap_pass'}));
  }
 }
 // Replay (decision 5): the cheap pass assigns the slots of the verified observations of this page with no TMDB call, hot ones first, inside the chunk's time. It repairs a
 // missing assignment whatever its cause. A page that does not fit is counted in `replayRemaining` and is reached again when the walk wraps.
 {
  const seen=new Set(),replay=[];
  for(const row of [...selected.items,...selected.touches]){const key=row.candidate.key;if(seen.has(key))continue;seen.add(key);if(freshlyVerified.has(key)&&decisions[key]?.status==='verified'&&row.candidate.shows?.length)replay.push(row.candidate);}
  replay.sort((a,b)=>(candidateIsHot(b,nowSelect)?1:0)-(candidateIsHot(a,nowSelect)?1:0)||String(a.key).localeCompare(String(b.key)));
  for(const candidate of replay){
   if(!cheapWorkFits(1)){assignment.replayRemaining++;continue;}
   if(await assignSlots(candidate.key,'replay_assignment'))assignment.replayed++;
   if(generationCollision)return programmeChanged();
  }
 }
 timings.cheapMs=Date.now()-cheapStarted;
 // The call cap and the time left are enforced at the request boundary: a candidate that would need a request beyond
 // either stops the loop. That is the budget running out, not a TMDB failure, so it sets no error and no retry time.
 const query=async path=>{
  const left=candidateDeadline-Date.now();
  if(tmdbCalls>=PAGED_TMDB_CALLS||left<PAGED_MIN_REQUEST_MS)throw budgetExhaustedError();
  tmdbCalls++;
  try{return await tmdbRequest(env,path,{timeoutMs:left});}
  catch(e){if(left<12000&&(e?.name==='TimeoutError'||e?.name==='AbortError'))throw budgetExhaustedError();throw e;}
 };
 // One Film and one decision per candidate, each its own fenced write: the Film first, so a crash between the two is
 // repaired by alias reuse, as on the document path. A decision another writer changed meanwhile stands.
 const saveCandidate=async(candidate,previous,filmEntry)=>{
  // Too late for a durable write that must still leave the final checkpoint its time: the candidate is not stored and not counted.
  if(Date.now()>persistLimit())return 'late';
  await heartbeat();
  if(filmEntry){
   if(!await publishedGenerationMatches(env,source.programmeRunId))return 'changed';
   const wrote=await inPhase('candidate_admission',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.upsertAdmissions(env,{[filmEntry[0]]:filmEntry[1]},{lease,canonicalDeadline:canonicalLimit()}))));
   if(!wrote)return 'changed';
   // An identity that already belongs to another film id is never merged: the chunk stops and backs off.
   if(wrote.refused.length)return 'refused';
   if(!wrote.written.includes(filmEntry[0]))return 'changed';
  }
  const wrote=await inPhase('candidate_decision',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.writeDecisionDelta(env,{[candidate.key]:{previous:previous??null,next:decisions[candidate.key]}},{lease}))));
  if(!wrote)return 'changed';
  if(wrote.skipped.some(item=>item.reason==='conflict'||item.reason==='observation_gone'||item.reason==='evidence_changed')){decisions[candidate.key]=previous;return 'skipped';}
  return 'saved';
 };
 const persistBudgetDefer=async(candidate,previous)=>{
  if(Date.now()+writeEstimate(PAGED_DEFER_WRITES)>persistLimit())return false;
  const next=budgetDeferDecision(previous,candidate,Date.now());
  await heartbeat();
  const wrote=await inPhase('candidate_decision',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.writeDecisionDelta(env,{[candidate.key]:{previous:previous??null,next}},{lease}))));
  if(!wrote)return 'changed';
  if(!wrote.written.includes(candidate.key))return false;
  deferredKeys.add(candidate.key);
  decisions[candidate.key]=next;
  return true;
 };
 const preview={},now=Date.now(),tmdbStarted=Date.now();
 // One revalidation of a drifted, verified observation: one detail call, then provenance (when a catalog-only Film lacks the titles), then the decision. Returns what the caller does next:
 // 'done' (a durable outcome was written: the decision with its anchor and/or failedDurations), 'skipped' (nothing durable was written: an admission or a decision write did not land, or no
 // duration was evaluated; the key stays eligible), 'break' (budget or error: stop revalidating this chunk) or 'changed' (the programme moved). A caller may treat 'skipped' as handled only
 // where retrying is not its job (the ordinary drift of pass 2); the cohort sweep keeps the key and the lap open.
 const revalidation={observations:0,revalidated:0,revalidation_failed:0,revalidation_exhausted:0,deferred:0};
 const revalidatedFirst=new Set();
 const revalidateDrift=async(key,previous,candidate,plan)=>{
   try{
    // AIR-684 (ADR 0224): the live revalidation request stays EXACTLY as it was until this Film is an approved observer (the enrichment schema applied and a retained Discovery membership). Only then does the same call also carry the tagged
    // image lists, the request shape of the producer's own fetch (`TMDB_DETAIL_QUERY`): never a second request, and a deployment alone changes nothing.
    // 'unknown' (the eligibility read itself failed) is never "no": the revalidation stays undone BEFORE any upstream request, so a retained member's drift event is not committed without its verified change.
    const eligibility=typeof CatalogEnrichmentDiscovery==='undefined'?'no':await CatalogEnrichmentDiscovery.observerEligible(env,previous.tmdbId);
    if(eligibility==='unknown'){revalidation.deferred++;return 'break';}
    const observer=eligibility==='yes';
    const movie=await query('movie/'+previous.tmdbId+'?language=ru-RU&append_to_response=credits,translations,alternative_titles'+(observer?',images&include_image_language=ru,en,null':''));
    if(observer&&await noteCatalogSourceChange(env,previous.tmdbId,movie,lease)==='failed'){revalidation.deferred++;return 'break';}
    // AIR-746: the gate below and the provenance write read this Film in full; the alias scan that selected the observation read its titles from the index.
    await hydrate(['tmdb_'+previous.tmdbId]);
    const known=knownScorerCandidates(aliasIndex,candidate);
    // The fresh detail is the runtime evidence of the stored TMDB id, even when the alias index already holds that Film with an older runtime; other editions stay as competitors.
    // AIR-503 / ADR 0158: the movie-detail gate below already requires the observed title among the titles of this TMDB detail, so a stored alias that TMDB does not list cannot reconfirm a duration.
    const catalogKey='tmdb_'+previous.tmdbId,catalogFilm=!knownTmdb.has(String(previous.tmdbId))?films[catalogKey]:null,authorityTitles=movieAuthorityTitles(movie);
    const scorerCandidates=known.some(row=>String(row.tmdbId)===String(movie.id))?known.map(row=>String(row.tmdbId)===String(movie.id)?{...row,runtime:movie.runtime??row.runtime??null}:row):[...known,{...searchHitCandidate(movie),runtime:movie.runtime??null}];
    const reconfirmed=[],failed=[];let proposed=null;
    for(const duration of plan.todo){
     if(plan.failed.length+failed.length>=DiscoveryAuthority.REVALIDATION_LIMIT)break;
     const alone={...candidate,duration,durations:[duration]};
     const observation={key,title:candidate.title,normalizedTitle:candidate.normalizedTitle,year:candidate.year??null,duration,durations:[duration]};
     const rescored=scoreFilmResolution({observation,candidates:scorerCandidates});
     const sameId=rescored.status==='accepted'&&String(rescored.acceptedTmdbId)===String(previous.tmdbId)&&!ownerRejected(previous,previous.tmdbId);
     let confirmed=false;
     if(sameId){
      const {gate}=await describedGate(query,alone,extra=>gateScoredCandidate(pinned,source,alone,rescored,{},films,now,{...extra,tmdbDetail:tmdbDetailFromMovie(movie),competitors:detailCompetitors(aliasIndex,alone,previous.tmdbId,structuralCompetitorForms(rescored))}));
      confirmed=gate.outcome==='detail_verified';
     }else if(rescored.status==='accepted'&&rescored.acceptedTmdbId!=null)proposed=String(rescored.acceptedTmdbId);
     (confirmed?reconfirmed:failed).push(duration);
    }
    if(!reconfirmed.length&&!failed.length)return 'skipped';
    const next=DiscoveryAuthority.decisionAfterRevalidation(previous,{reconfirmed,failed,proposedTmdbId:proposed},{evidenceKey:candidateEvidence(candidate),checkedAt:new Date().toISOString(),provenance:{authority:'tmdb_detail',searchHit:false,priorAlias:false,ownerReviewed:false,movieId:String(movie.id),runtime:movie.runtime??null,releaseYear:Number(String(movie.release_date||'').slice(0,4))||null,matchedTitle:candidate.normalizedTitle,programmeRunId:source.programmeRunId||null}});
    // A duration that the movie authority reconfirmed alone is independent evidence: record that movie's own titles as the Film's provenance (one fenced admission write).
    // The provenance is written BEFORE the decision that makes the duration an anchor. The anchor ends the drift that triggers this revalidation, so a decision stored first and a
    // provenance write that then failed or was skipped could never be retried. If the budget does not fit both writes, or the write does not land, nothing durable has changed and the
    // next chunk evaluates the duration again (the provenance write is idempotent: it happens only while a title is missing).
    const missingTitles=reconfirmed.length&&catalogFilm?authorityTitles.filter(title=>!(catalogFilm.movieTitles||[]).includes(title)):[];
    if(missingTitles.length){
     if(Date.now()+writeEstimate(3)>persistLimit()){revalidation.deferred++;return 'break';}
     const recorded={...catalogFilm,movieTitles:[...new Set([...(catalogFilm.movieTitles||[]),...authorityTitles])],aliases:[...new Set([...(catalogFilm.aliases||[]),...authorityTitles])]};
     await heartbeat();
     const stored=await inPhase('revalidation',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.upsertAdmissions(env,{[catalogKey]:recorded},{lease,canonicalDeadline:canonicalLimit()}))));
     if(!stored)return 'changed';
     if(!stored.written.includes(catalogKey)){revalidation.deferred++;return 'skipped';}
     films[catalogKey]=recorded;indexFilm(recorded);
    }
    await heartbeat();
    const wrote=await inPhase('revalidation',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.writeDecisionDelta(env,{[key]:{previous,next,check:reconfirmed.length>0}},{lease}))));
    if(!wrote)return 'changed';
    if(!wrote.written.includes(key))return 'skipped';
    decisions[key]=next;
    revalidation.revalidated+=reconfirmed.length;revalidation.revalidation_failed+=failed.length;
    if(plan.failed.length+failed.length>=DiscoveryAuthority.REVALIDATION_LIMIT)revalidation.revalidation_exhausted++;
    if(reconfirmed.length&&Date.now()+writeEstimate(1)<=persistLimit())await assignSlots(key,'revalidation_assignment');
    if(generationCollision)return 'changed';
    return 'done';
   }catch(e){
    if(e?.name==='BudgetExhaustedError'){revalidation.deferred++;return 'break';}
    if(e?.name==='LeaseLostError'){e.timings??={...timings,sinceStartMs:Date.now()-t0,failedAt:'revalidation'};throw e;}
    if(e?.code&&TYPED_DISCOVERY_CODES.has(e.code))throw e;
    error=String(e.message).slice(0,120);retryAt=e.retryAt||new Date(Date.now()+60000).toISOString();return 'break';
   }
 };

 // AIR-503 (owner decision, 20 Nov 2026; handoff of 21 Nov 2026), pass 1. A verified `known_epg_alias` decision of a catalog-only Film whose observed title the movie authority has not
 // given the Film (the scan no longer confirms its slots) is revalidated BEFORE the candidates that have no decision, at most PAGED_LEGACY_REVALIDATION_KEYS per chunk and only while a
 // request and its writes still fit. The cohort comes from its own keyset read (`selectLegacyAliasObservations`), not from `driftSeen` and `candidateByKey`: those are the replay page and
 // the touch page, two independent cursors that meet by chance, and a resting replay has no drifts at all. Provenance still comes only from the movie-detail gate inside revalidateDrift;
 // this pass changes which work goes first and how it is found, not what counts as evidence. Every other drifted decision keeps its place after the candidates (pass 2).
 const sweepBefore=Number(legacyTotals.sweepChunks)||0;
 const legacy={eligible:0,attempted:0,deferred:0,scanned:0,queries:0,resting:legacyResting,lapComplete:false,pending:false,capReached:!legacyResting&&sweepBefore>=PAGED_LEGACY_SWEEP_CHUNKS};
 let nextLegacyAfter=legacyAfter,nextLegacyLapAt=legacyLapAt,legacyRan=false,legacyCurtailed=false;
 const legacyCapable=typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.planRevalidation==='function'&&typeof DiscoveryAuthority.selectLegacyAliasObservations==='function';
 if(!error&&!legacyResting&&!legacy.capReached&&typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.planRevalidation==='function'&&typeof DiscoveryAuthority.selectLegacyAliasObservations==='function'&&Date.now()+PAGED_MIN_REQUEST_MS+writeEstimate(3)<=persistLimit()){
  const legacyPlans=new Map();
  const picked=await inPhase('revalidation',()=>guarded(()=>DiscoveryAuthority.selectLegacyAliasObservations(env,{after:legacyAfter,now:Date.now(),want:PAGED_LEGACY_REVALIDATION_KEYS,shouldStop:()=>Date.now()>=walkDeadline,beforeQuery:heartbeat,
   accept:(observed,previous,minutes)=>{
    if(previous?.status!=='verified'||previous.identitySource!=='known_epg_alias'||knownTmdb.has(String(previous.tmdbId)))return false;
    const catalog=films['tmdb_'+previous.tmdbId];
    if(!catalog||movieTitleKeys(catalog).has(observed.normalizedTitle))return false;
    const plan=DiscoveryAuthority.planRevalidation(previous,minutes);
    if(!plan.eligible||plan.exhausted||!plan.todo.length)return false;
    legacyPlans.set(observed.key,plan);return true;
   }})));
  if(!picked)return programmeChanged();
  legacyRan=true;
  legacy.scanned=picked.scanned;legacy.queries=picked.queries;legacy.eligible=picked.rows.length;legacy.lapComplete=picked.lapComplete;
  nextLegacyAfter=picked.after;
  let lastHandled=legacyAfter,holdAfter=null;
  for(const row of picked.rows){
   const key=row.candidate.key,plan=legacyPlans.get(key);
   if(Date.now()+PAGED_MIN_REQUEST_MS+writeEstimate(3)>persistLimit()){legacy.deferred++;revalidation.deferred++;if(holdAfter===null)holdAfter=lastHandled;legacyCurtailed=true;break;}
   decisions[key]=row.decision;
   revalidatedFirst.add(key);revalidation.observations++;legacy.attempted++;
   const outcome=await revalidateDrift(key,row.decision,row.candidate,plan);
   if(outcome==='changed')return programmeChanged();
   if(outcome==='break'){legacy.deferred++;if(holdAfter===null)holdAfter=lastHandled;legacyCurtailed=true;break;}
   // A write that did not land is no outcome: the key keeps the cursor and the lap open, so a later chunk asks again (bounded by the sweep cap). The keys after it still get their turn,
   // and their durable outcomes remove them from the filter, so the retry does not repeat them.
   if(outcome==='skipped'){legacy.deferred++;if(holdAfter===null)holdAfter=lastHandled;legacyCurtailed=true;continue;}
   if(holdAfter===null)lastHandled=key;
  }
  if(holdAfter!==null)nextLegacyAfter=holdAfter;
  // The lap is complete only when the read reached the end of the cohort and nothing was curtailed; the next lap then waits PAGED_LEGACY_RELAP_MS.
  if(legacyCurtailed){legacy.lapComplete=false;}
  else if(picked.lapComplete)nextLegacyLapAt=new Date().toISOString();
 }
 // The sweep is pending while a lap is unfinished and the cap is not reached. A chunk that could not even start the read for lack of time still counts as a sweep chunk, so the cap
 // bounds every path. (An error ends the series through its own stage; a resting cohort or a reached cap is not pending.)
 legacy.pending=legacyCapable&&!legacyResting&&!legacy.capReached&&!(legacyRan&&legacy.lapComplete&&!legacyCurtailed);
 legacy.totals={attempted:(Number(legacyTotals.attempted)||0)+legacy.attempted,deferred:(Number(legacyTotals.deferred)||0)+legacy.deferred,scannedLaps:(Number(legacyTotals.scannedLaps)||0)+(legacy.lapComplete?1:0),sweepChunks:sweepBefore+(legacy.pending?1:0)};
 if(!error)for(const candidate of pending){
  // Start a candidate only if a request and its two writes still fit before the durable-write deadline.
  if(tmdbCalls>=PAGED_TMDB_CALLS||Date.now()+PAGED_MIN_REQUEST_MS+writeEstimate(2)>persistLimit())break;
  let previous=decisions[candidate.key];
  const held=descriptionRecheck(candidate,previous)?previous:null;
  const callsAtStart=tmdbCalls;
  const fenced=await persistBudgetDefer(candidate,previous);
  if(fenced==='changed')return programmeChanged();
  if(!fenced)break;
  previous=decisions[candidate.key];
  try{
   let candidates=knownScorerCandidates(aliasIndex,candidate);
   const observation={key:candidate.key,title:candidate.title,normalizedTitle:candidate.normalizedTitle,year:candidate.year??null,duration:candidate.duration??null,durations:candidate.durations};
   let score=scoreFilmResolution({observation,candidates});
   const rejectedTop=ownerRejected(previous,score.acceptedTmdbId);
   const searched=rejectedTop||!catalogAnswersTitle(score);
   if(searched)candidates=[...candidates,...await scoredSearchCandidates(query,candidate)],score=scoreFilmResolution({observation,candidates});
   const proposed=[];
   let filmEntry=null,newFilm=false,seedMovie=null,namesakes=null;
   if(ownerRejected(previous,score.acceptedTmdbId)){
    recordUncertain(decisions,candidate,'no_confident_match',now);
    preview[candidate.key]=scorePreview(candidate,score,{outcome:'candidate_decision',reason:'owner_rejected',candidateDecision:{status:'no_confident_match'}},proposed);
   }else{
    // AIR-746: the gate reads the accepted Film in full (genres, synopsis, identity); the index holds only its titles.
    if(score.acceptedTmdbId!=null)await hydrate(['tmdb_'+score.acceptedTmdbId]);
    let gate=gateScoredCandidate(pinned,source,candidate,score,decisions,films,now);
    let movie=null;
    if(gate.outcome==='needs_verification'&&score.status==='accepted'&&score.acceptedTmdbId&&!ownerRejected(previous,score.acceptedTmdbId)){
     movie=await query('movie/'+score.acceptedTmdbId+'?language=ru-RU&append_to_response=credits,translations,alternative_titles');
     ({gate,namesakes}=await describedGate(query,candidate,extra=>gateScoredCandidate(pinned,source,candidate,score,decisions,films,now,{...extra,tmdbDetail:tmdbDetailFromMovie(movie),competitors:detailCompetitors(aliasIndex,candidate,score.acceptedTmdbId,structuralCompetitorForms(score)),newFilm:!knownTmdb.has(String(movie.id))&&!films['tmdb_'+movie.id]})));
    }
    preview[candidate.key]=scorePreview(candidate,score,gate,proposed);
    if(gate.outcome==='candidate_decision')recordUncertain(decisions,candidate,gate.candidateDecision.status,now,gate.candidateDecision.reason||gate.reason||null);
    else if(gate.outcome==='needs_verification')recordNeedsVerification(decisions,candidate,score,now,POLICY_HOLD_REASONS.has(gate.reason)?gate.reason:null);
    else if(gate.outcome==='detail_verified'){
     const id=knownTmdb.get(String(movie.id))||'tmdb_'+movie.id;
     if(knownTmdb.has(String(movie.id))){
      if(!await attachWatchlistShowing(env,source.programmeRunId,id,candidate,fence)||!await publishedGenerationMatches(env,source.programmeRunId))return programmeChanged();
     }else{
      await hydrate([id]);
      const old=films[id];
      films[id]=catalogFilmFromDetail(movie,candidate,old,source.programmeRunId,id,writeAvailability);indexFilm(films[id]);if(!old)seedMovie=movie;
      filmEntry=[id,films[id]];
      newFilm=!old;
      if(newFilm)added++;
     }
     decisions[candidate.key]={...fenceCarry(decisions[candidate.key]),status:'verified',filmId:id,tmdbId:String(movie.id),canonicalIdentity:'tmdb:'+movie.id,identitySource:'tmdb_detail',checkedAt:new Date().toISOString(),evidenceKey:candidateEvidence(candidate),anchor:verifiedAnchor(pinned,source,candidate,candidates,observation,movie,decisions,films,now,aliasIndex,namesakes),provenance:{authority:'tmdb_detail',searchHit:searched,priorAlias:false,ownerReviewed:false,movieId:String(movie.id),runtime:movie.runtime??null,releaseYear:Number(String(movie.release_date||'').slice(0,4))||null,matchedTitle:candidate.normalizedTitle,programmeRunId:source.programmeRunId||null,...descriptionProvenance(gate)},scoring:{scorerVersion:score.scorerVersion,status:score.status,reason:score.reason,acceptedTmdbId:score.acceptedTmdbId??null},...ownerMarkerCarry(previous)};
    }
   }
   if(held&&decisions[candidate.key]?.status!=='verified')decisions[candidate.key]=descriptionRecheckKept(held);
   const saved=await saveCandidate(candidate,previous,filmEntry);
   if(saved==='changed')return programmeChanged();
   if(saved==='late'){if(newFilm){added--;delete films[filmEntry[0]];}if(tmdbCalls>callsAtStart&&!deferredKeys.has(candidate.key))starved.push({candidate,previous});break;}
   if(saved==='skipped'){deferredKeys.delete(candidate.key);continue;}
   if(saved==='refused'){
    error='admission_identity_conflict';retryAt=new Date(Date.now()+3600000).toISOString();if(newFilm){added--;delete films[filmEntry[0]];}
    // A refused identity does not change by asking again, so a re-checked hold is closed here too.
    if(held){decisions[candidate.key]=descriptionRecheckKept(held);if(await saveCandidate(candidate,previous,null)==='changed')return programmeChanged();}else decisions[candidate.key]=previous;
    break;
   }
   deferredKeys.delete(candidate.key);
   // ADR 0179 decision 1: only a committed, verified admission may leave a remembered no-poster answer (after the candidate and its film are saved).
   if(seedMovie&&newFilm)await catalogPosterSeedNegative(env,seedMovie);
   checked++;
   if(decisions[candidate.key]?.status==='verified'&&Date.now()<persistLimit())await assignSlots(candidate.key,'candidate_assignment');
   if(generationCollision)return programmeChanged();
  }catch(e){
   if(e?.name==='BudgetExhaustedError'){if(tmdbCalls>callsAtStart&&!deferredKeys.has(candidate.key)){decisions[candidate.key]=previous;starved.push({candidate,previous});}break;}
   if((e?.name==='TimeoutError'||e?.name==='AbortError')&&tmdbCalls>callsAtStart){if(!deferredKeys.has(candidate.key)){decisions[candidate.key]=previous;starved.push({candidate,previous});}break;}
   if(e?.name==='TimeoutError'||e?.name==='AbortError')break;
   if(e?.name==='LeaseLostError'){e.timings??={...timings,sinceStartMs:Date.now()-t0,failedAt:'tmdb'};throw e;}
   if(e?.code&&TYPED_DISCOVERY_CODES.has(e.code))throw e;
   if(held&&finalTmdbError(e)){
    decisions[candidate.key]=descriptionRecheckKept(held);
    const saved=await saveCandidate(candidate,previous,null);
    if(saved==='changed')return programmeChanged();
    if(saved!=='saved')break;
    deferredKeys.delete(candidate.key);checked++;continue;
   }
   error=String(e.message).slice(0,120);retryAt=e.retryAt||new Date(Date.now()+60000).toISOString();break;
  }
 }
 if(starved.length&&Date.now()+writeEstimate(1)<=persistLimit()){
  const nowDefer=Date.now();
  const delta={};
  for(const item of starved)if(!deferredKeys.has(item.candidate.key))delta[item.candidate.key]={previous:item.previous??null,next:budgetDeferDecision(item.previous,item.candidate,nowDefer)};
  if(Object.keys(delta).length){
   await heartbeat();
   const wrote=await inPhase('candidate_decision',()=>guarded(()=>timedWrite(()=>DiscoveryAuthority.writeDecisionDelta(env,delta,{lease}))));
   if(!wrote)return programmeChanged();
   for(const key of wrote.written)deferredKeys.add(key);
   for(const item of starved){
    if(deferredKeys.has(item.candidate.key)&&delta[item.candidate.key])decisions[item.candidate.key]=delta[item.candidate.key].next;
   }
  }
 }
 deferred=deferredKeys.size;

 // ADR 0142 decision 6: bounded revalidation of the drifted durations of verified observations, after every candidate that has no decision, with the TMDB calls and the time that are left.
 // Each duration is evaluated alone, without the stored decision as a confirmation. A budget stop, a TMDB failure or a rate limit completes no evaluation and records nothing.
 if(!error&&typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.planRevalidation==='function'){
  for(const [key,entry] of [...driftSeen].sort((a,b)=>String(a[0]).localeCompare(String(b[0])))){
   if(revalidatedFirst.has(key))continue;
   const previous=decisions[key],candidate=candidateByKey.get(key);
   if(!candidate)continue;
   const plan=DiscoveryAuthority.planRevalidation(previous,[...entry.minutes]);
   if(!plan.eligible)continue;
   revalidation.observations++;
   if(plan.exhausted){revalidation.revalidation_exhausted++;continue;}
   if(!plan.todo.length)continue;
   if(tmdbCalls>=PAGED_TMDB_CALLS||Date.now()+PAGED_MIN_REQUEST_MS+writeEstimate(2)>persistLimit()){revalidation.deferred++;break;}
   const outcome=await revalidateDrift(key,previous,candidate,plan);
   if(outcome==='changed')return programmeChanged();
   if(outcome==='break')break;
  }
 }
 const waitingRetry=(Number.isInteger(selected.waitingRetry)?selected.waitingRetry:0)+deferred;
 const waitingWake=waitingRetry>0?(selected.nextRetryAt&&Date.parse(selected.nextRetryAt)>Date.now()?selected.nextRetryAt:new Date(Date.now()+PAGED_BUDGET_BACKOFF_MS).toISOString()):null;
 // Candidates waiting, none stored, and no per-candidate defer: the whole hop backs off.
 // Series backoff only when nothing started TMDB and no per-key fence landed. A late TMDB after a pre-fence is fairness, not this.
 // A chunk whose batched replay wrote assigned rows and has more to restore made real progress: backing it off for five minutes would limit the recovery of a new generation to one
 // replay slice per backoff. Without that progress, or once the lap is complete, the series backs off as before.
 const replayProgress=replayRun.complete===false&&replayRun.outcomes.assigned>0;
 if(!error&&pending.length&&checked===0&&deferred===0&&tmdbCalls===0&&!replayProgress){error='wall_budget';retryAt=new Date(Date.now()+PAGED_BUDGET_BACKOFF_MS).toISOString();}
 timings.tmdbMs=Date.now()-tmdbStarted;
 // AIR-374 P3c: the catch-up of the canonical Discovery admission, once per completed paged chunk (the one path every Discovery hop runs, with or without a new admission): the origin's own due receipts and the sweep of current movie admissions without a
 // trusted canonical Film. One cached marker read below the marker `open`; bounded and never throws at `open`; skipped when the chunk has no time left for it.
 if(typeof CanonicalDiscoveryAdmission!=='undefined'&&Date.now()<canonicalLimit()){try{await CanonicalDiscoveryAdmission.admitDiscoveryFilms(env,{films:{},written:[],deadline:canonicalLimit()});}catch{/* the chunk keeps its own outcome */}}
 // The prediction queue is not refreshed here: that call has no bound of its own. The runner does NOT rebuild it on every step (AIR-431): a batch start
 // refreshes it only when its gate or its priority basis is stale. AIR-529: new `published_epg_show` assignments inside the same programmeRunId change
 // `PublishedEpg.assignedShowsSignature`, and the next batch preflight sees that as priority-due (or, if unreadable, degraded) and rebuilds hot/cold before it selects.
 // The preview is this chunk's scored outcomes. remaining is the SQL actionable set minus what this chunk settled, not the page.
 if((walkComplete||checked>0)&&Date.now()+writeEstimate(1)<=persistLimit()){try{await fence();await timedWrite(()=>saveScorePreview(env,source,preview));}catch(e){if(e&&typeof e==='object'&&!e.failedAt)e.failedAt='preview';throw lost(e,'preview');}}
 timings.writeMaxMs=writeCostMs;
 const settled=checked+screenedOut+knownAliases;
 const remaining=Number.isInteger(selected.remaining)?Math.max(0,selected.remaining-settled-deferred):null;
 // AIR-1005: candidates an earlier chunk deferred to their own retry time do not pace a lap that is moving: the series continues inside its chunk budget and takes the wake once the lap ends. A lap that did not move waits as before.
 if(!error&&!retryAt&&remaining===0&&waitingRetry>0&&!(lapPending&&lapAdvanced))retryAt=waitingWake;
 // Cursor losslessness: advance only through a key-ordered prefix that this chunk handled (cheap skip, TMDB
 // checked, or a stored budget defer). Unprocessed pending keys stay at or after the cursor; a wrap revisits them.
 const handled=new Set();
 for(const row of selected.items)if(!queued.has(row.candidate.key))handled.add(row.candidate.key);
 for(const candidate of pending.slice(0,checked))handled.add(candidate.key);
 for(const key of deferredKeys)handled.add(key);
 let nextAfter=selectAfter;
 for(const row of selected.items){
  if(!handled.has(row.candidate.key))break;
  nextAfter=row.candidate.key;
 }
 if(!selected.items.length&&remaining===0)nextAfter=selected.after||'';
 const nextTouchAfter=selected.touches.length?selected.touchAfter||touchAfter:touchAfter;
 const summary={schemaVersion:2,assignment,revalidation,stage:error||cheapRemaining>0||lapPending||remaining==null||remaining>0||waitingRetry>0||(legacy.pending&&!error)||receiptResume?'partial':'complete',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched:touchedWritten,added,remaining,cheapRemaining,deferred,waitingRetry,error,retryAt,at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,paged:true,maxPage,itemCount:source.itemCount,tmdbCalls,selectAfter:nextAfter,touchAfter:nextTouchAfter,screenAfter:selected.screens?selected.screenAfter:screenAfter,receiptAfter:receiptResume,replayAfter:replayRun.after||'',replayLapAt:nextReplayLapAt,...(bindState?{bindAfter:bindState.after,bindLapAt:bindState.lapAt,...(bindRun?{binding:{pages:bindRun.pages,tuples:bindRun.tuples,attached:bindRun.attached,unattached:bindRun.unattached,oversize:bindRun.oversize,written:bindRun.written,complete:bindRun.complete===true}}:{})}:{}),legacyAfter:nextLegacyAfter,legacyLapAt:nextLegacyLapAt,legacyRevalidation:legacy,legacyPending:!!(legacy.pending&&!error),...(laps?{laps,lapPending}:{}),replayStats,timings};
 try{await fence();}catch(e){throw lost(e,'final');}
 // `preCommitMs` is what the stored status carries: the time up to its own write. The status write, the continuation
 // checkpoint and the total through that checkpoint are measured after the writes and reach only the returned
 // summary and the step diagnostic, so a quick pre-write figure is never read as a finished checkpoint.
 timings.preCommitMs=Date.now()-t0;
 const statusStarted=Date.now();
 await inPhase('final_checkpoint',async()=>{
  try{
   await saveJSON(env,'epg/discovery-status.json',summary);
   timings.statusMs=Date.now()-statusStarted;
   const checkpointStarted=Date.now();
   if(checkpoint)await checkpoint(summary);
   timings.checkpointMs=Date.now()-checkpointStarted;
  }catch(e){
   // AIR-687: a fence refusal of the final write comes after the chunk's durable decisions and assignments; its real counts travel with the error so the re-evaluation checkpoint reports them once (not enumerable: never serialised).
   if(e&&typeof e==='object'&&e.code==='discovery_fence'&&!e.chunkSummary){try{Object.defineProperty(e,'chunkSummary',{value:summary,enumerable:false,writable:true,configurable:true});}catch{}}
   throw e;
  }
 });
 timings.totalMs=Date.now()-t0;
 return summary;
}
// AIR-342. The chunk's ledger is its own parse and is never written back. Its fields serve three readers:
// - the cheap pass, the counts, the filters and the observation index read the key, titles, year, durations, shows,
//   lastAiring, lastSeenAt, seenInLatestSnapshot and the confirmed id;
// - the cheap pass also adds the raw titles of a touched observation to its Film's aliases;
// - a detail-verified Film takes the raw titles and, when TMDB has no overview, the EPG description of its candidate.
// So an R2 ledger is streamed without the description and the airing counters (`compactLedgerItem`), which are about
// half of its bytes, and once the chunk has chosen its candidates every other observation also releases its raw
// titles (`releaseLedgerDetail`). A chosen candidate whose description was not kept reads it back on demand.
const LEDGER_DETAIL_FIELDS=['description','rawTitles','firstAiring','airings','lastSeenProgrammeRunId'];
const LEDGER_STREAM_DROPPED=['description','firstAiring','airings','lastSeenProgrammeRunId'];
function compactLedgerItem(item){
 if(item&&typeof item==='object'){if(longDescription(item))item.longDescription=true;for(const field of LEDGER_STREAM_DROPPED)if(item[field]!==undefined)item[field]=undefined;}
 return item;
}
function releaseLedgerDetail(items,keep){
 for(const item of items){
  if(keep.has(item))continue;
  for(const field of LEDGER_DETAIL_FIELDS)if(item[field]!==undefined)item[field]=undefined;
 }
}
// The EPG description of one observation, streamed from the same ledger the chunk pinned. Null when the ledger or the
// observation is gone or carries none.
async function ledgerDescription(pinned,key){
 let found=null;
 await loadJSON(pinned,'epg/discovery-latest.json',{item:item=>{if(item?.key===key&&typeof item.description==='string')found=item.description;return null;}});
 return found;
}
// AIR-353: `entryAt` is when advanceDiscovery began. The gap to the chunk's own clock is `preChunkMs`: the preflight reads
// (continuation, lease, generation, programme) that `totalMs` does not cover.
async function resolveDiscoveryChunk(env,report,limit,lease=null,checkpoint=null,entryAt=null,chunkBudgetMs=PAGED_CHUNK_BUDGET_MS){
 const startedAt=new Date().toISOString(),deadline=Date.now()+22000,pinned=await pinEpg(env),writeAvailability=pinned?.epgPin?.authority!=='d1',hopId=lease?.id??null;
 const inPhase=async(name,fn)=>{try{return await fn();}catch(e){if(e&&typeof e==='object'&&!e.failedAt)e.failedAt=name;throw e;}};
 // Every durable write below, including those inside helpers, is preceded by a lease renewal; a lost lease aborts the chunk before the write.
 const fence=async()=>{if(lease&&!await renewDiscoveryLease(env,lease))throw leaseLostError();};
 // AIR-342: the inputs are read one after another. Each R2 JSON is held as its text and its parsed tree while it is
 // parsed, so reading the ledger (tens of MB) beside the catalog and the decisions put all of them in memory at once.
 let streamed=false,source;
 // AIR-746: under D1 authority `descriptor` returns the paged descriptor (size, and archive unless `archiveCounts` is false) without reading a row; the R2 reader ignores both and streams `item` as before.
 try{source=await inPhase('preflight',()=>loadJSON(pinned,'epg/discovery-latest.json',{descriptor:true,archiveCounts:false,item:item=>{streamed=true;return compactLedgerItem(item);}}));}
 catch(e){
  // The streamed reader refuses a document without an `items` array, which a whole parse returns as is; that ledger
  // keeps its old outcome below (awaiting_epg_discovery). Any other failure is the chunk's error, as before.
  if(e?.message!=='Discovery ledger JSON is incomplete')throw e;
  streamed=false;source=await loadJSON(pinned,'epg/discovery-latest.json');
 }
 if(source?.paged)return resolvePagedDiscoveryChunk(env,report,limit,lease,checkpoint,source,startedAt,hopId,fence,pinned,entryAt,chunkBudgetMs);
 // AIR-426. Under D1 authority a ledger of READ_CAP rows or fewer is read whole, which sends the chunk down the whole-ledger path below. That path
 // saves the whole decision map, and a whole-map save fails closed (`discovery_bounded` above READ_CAP decisions, `discovery_fence` for any decision
 // whose observation is not in the active ledger). A frozen production ledger never gets there (47,059 rows), but a bounded one has the size of
 // one scan (20,568 rows on 10 November, 19,821 and 20,506 earlier), against 32,530 stored decisions of which 4,995 have no active observation. The D1 chunk is
 // the paged one whatever the size; this is the same descriptor the reader gives above READ_CAP.
 if(Array.isArray(source?.items)&&source.archive?.source==='d1')return resolvePagedDiscoveryChunk(env,report,limit,lease,checkpoint,{...source,paged:true,itemCount:source.items.length,items:null},startedAt,hopId,fence,pinned,entryAt,chunkBudgetMs);
 if(!source?.items)return {stage:'awaiting_epg_discovery',checked:0,remaining:null};
 const last=await loadJSON(pinned,'epg/discovery-status.json');
 if(last?.retryAt&&Date.parse(last.retryAt)>Date.now())return {...last,stage:'backoff',checked:0};
 const resolution=await loadJSON(pinned,'epg/discovery-resolution.json');
 let films=await loadJSON(pinned,'epg/discovered-films.json')||{};
 const decisions=resolution||{},watchlist=(report.films||[]),knownTmdb=new Map(watchlist.filter(f=>f.tmdbId).map(f=>[String(f.tmdbId),String(f.id)])),aliasIndex=new Map();
 const indexFilm=film=>{if(!film?.tmdbId)return;for(const alias of new Set([film.title,film.original,...(film.aliases||[])])){const key=epgTitleParts(alias).normalizedTitle;if(!key)continue;const entries=aliasIndex.get(key)||new Map();entries.set(String(film.tmdbId),film);aliasIndex.set(key,entries);}};
 for(const film of [...Object.values(films),...watchlist])indexFilm(film);
 let screenedOut=0,knownAliases=0,touched=0,migrated=0;for(const film of Object.values(films))if(film.tmdbId&&film.canonicalIdentity!=='tmdb:'+film.tmdbId){film.canonicalIdentity='tmdb:'+film.tmdbId;migrated++;}
 // Cheap pass updates availability for known identities even though no new lookup is needed.
 for(const candidate of source.items){const decision=decisions[candidate.key],reason=screenedNonfilmReason(candidate,decision);if(reason){if(decision?.status!=='excluded_nonfilm'){decisions[candidate.key]={...ownerMarkerCarry(decision),status:'excluded_nonfilm',reason,checkedAt:startedAt};screenedOut++;}continue;}
  if(candidate.confirmedTmdbId&&(!decision||decision.status==='excluded_nonfilm')&&!ownerRejected(decision,candidate.confirmedTmdbId)&&!(ownerPolicyExcludedTmdb(candidate.confirmedTmdbId)&&!films['tmdb_'+candidate.confirmedTmdbId])){decisions[candidate.key]={...fenceCarry(decision),status:'verified',filmId:knownTmdb.get(candidate.confirmedTmdbId)||'tmdb_'+candidate.confirmedTmdbId,tmdbId:candidate.confirmedTmdbId,identitySource:'known_epg_alias',checkedAt:startedAt};knownAliases++;}
  const verified=decisions[candidate.key];if(verified?.status==='verified'){const key='tmdb_'+verified.tmdbId,film=films[key];if(film&&candidateIsHot(candidate)){films[key]=touchCanonicalFilm(film,candidate,source.programmeRunId,writeAvailability,independentTitleEvidence(verified));indexFilm(films[key]);touched++;}}
 }
 if(touched||migrated){if(!await saveDiscoveredFilms(env,films,source.programmeRunId,fence))return {schemaVersion:2,stage:'programme_changed',startedAt,at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,checked:screenedOut+knownAliases,screenedOut,reused:knownAliases,touched,tmdbCalls:0,added:0,remaining:null,hotRemaining:null,error:null,retryAt:null,currentProgrammeRunId:null};}if(screenedOut||knownAliases){await fence();await saveJSON(env,'epg/discovery-resolution.json',decisions);}
 await fence();await saveJSON(env,'epg/discovery-status.json',{schemaVersion:2,stage:'partial',startedAt,at:new Date().toISOString(),programmeRunId:source.programmeRunId||null,hopId,checked:screenedOut+knownAliases,screenedOut,reused:knownAliases,touched,tmdbCalls:0,added:0,remaining:null,hotRemaining:null,error:null,retryAt:null,checkpoint:'cheap_pass'});
 const preview={},now=Date.now(),pending=source.items.filter(c=>resolutionActionability(c,decisions[c.key],now)),hotRank=new Map(pending.map(c=>[c,candidateIsHot(c,now)?1:0]));
 pending.sort((a,b)=>hotRank.get(b)-hotRank.get(a)||Number(!!b.year)-Number(!!a.year)||b.lastAiring-a.lastAiring||a.key.localeCompare(b.key));
 const selected=pending.slice(0,limit);
 pending.length=0;hotRank.clear();
 releaseLedgerDetail(source.items,new Set(selected));
 let checked=0,added=0,tmdbCalls=0,error=null,retryAt=null;
 const query=async path=>{tmdbCalls++;return tmdbRequest(env,path);};
 const persistDecisions=async()=>{await fence();await saveJSON(env,'epg/discovery-resolution.json',decisions);checked++;};
 for(const candidate of selected){
  if(Date.now()>deadline||tmdbCalls>=16)break;
  const held=descriptionRecheck(candidate,decisions[candidate.key])?decisions[candidate.key]:null;
  try{
   let candidates=knownScorerCandidates(aliasIndex,candidate);
   const observation={key:candidate.key,title:candidate.title,normalizedTitle:candidate.normalizedTitle,year:candidate.year??null,duration:candidate.duration??null,durations:candidate.durations};
   let score=scoreFilmResolution({observation,candidates});
   const rejectedTop=ownerRejected(decisions[candidate.key],score.acceptedTmdbId);
   let searched=rejectedTop||!catalogAnswersTitle(score);
   if(searched)candidates=[...candidates,...await scoredSearchCandidates(query,candidate)],score=scoreFilmResolution({observation,candidates});
   const proposed=[];
   if(ownerRejected(decisions[candidate.key],score.acceptedTmdbId)){recordUncertain(decisions,candidate,'no_confident_match',now);preview[candidate.key]=scorePreview(candidate,score,{outcome:'candidate_decision',reason:'owner_rejected',candidateDecision:{status:'no_confident_match'}},proposed);await fence();await saveJSON(env,'epg/discovery-resolution.json',decisions);checked++;continue;}
   let gate=gateScoredCandidate(pinned,source,candidate,score,decisions,films,now);
   let movie=null,namesakes=null;
   if(gate.outcome==='needs_verification'&&score.status==='accepted'&&score.acceptedTmdbId&&!ownerRejected(decisions[candidate.key],score.acceptedTmdbId)){
    movie=await query('movie/'+score.acceptedTmdbId+'?language=ru-RU&append_to_response=credits,translations,alternative_titles');
    if(streamed&&candidate.longDescription&&candidate.description===undefined)candidate.description=await ledgerDescription(pinned,candidate.key)??undefined;
    ({gate,namesakes}=await describedGate(query,candidate,extra=>gateScoredCandidate(pinned,source,candidate,score,decisions,films,now,{...extra,tmdbDetail:tmdbDetailFromMovie(movie),competitors:detailCompetitors(aliasIndex,candidate,score.acceptedTmdbId,structuralCompetitorForms(score)),newFilm:!knownTmdb.has(String(movie.id))&&!films['tmdb_'+movie.id]})));
   }
   preview[candidate.key]=scorePreview(candidate,score,gate,proposed);
   if(gate.outcome==='candidate_decision')recordUncertain(decisions,candidate,gate.candidateDecision.status,now,gate.candidateDecision.reason||gate.reason||null);
   else if(gate.outcome==='needs_verification')recordNeedsVerification(decisions,candidate,score,now,POLICY_HOLD_REASONS.has(gate.reason)?gate.reason:null);
   else if(gate.outcome==='detail_verified'){
    const id=knownTmdb.get(String(movie.id))||'tmdb_'+movie.id;
    let saved=true,seedNew=false;
    if(knownTmdb.has(String(movie.id)))saved=await attachWatchlistShowing(env,source.programmeRunId,id,candidate,fence);
    else{
     const old=films[id];if(!old)added++;seedNew=!old;
     if(streamed&&!movie.overview&&candidate.description===undefined)candidate.description=await ledgerDescription(pinned,candidate.key)??undefined;
     films[id]=catalogFilmFromDetail(movie,candidate,old,source.programmeRunId,id,writeAvailability);indexFilm(films[id]);saved=await saveDiscoveredFilms(env,films,source.programmeRunId,fence);}
    if(!saved||!await publishedGenerationMatches(env,source.programmeRunId))return {schemaVersion:2,stage:'programme_changed',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched,tmdbCalls,added,remaining:null,hotRemaining:null,error:null,retryAt:null,at:new Date().toISOString(),programmeRunId:source.programmeRunId};
    // ADR 0179 decision 1: seed only after the film is saved and the generation still matches.
    if(seedNew)await catalogPosterSeedNegative(env,movie);
    decisions[candidate.key]={...fenceCarry(decisions[candidate.key]),status:'verified',filmId:id,tmdbId:String(movie.id),canonicalIdentity:'tmdb:'+movie.id,identitySource:'tmdb_detail',checkedAt:new Date().toISOString(),evidenceKey:candidateEvidence(candidate),anchor:verifiedAnchor(pinned,source,candidate,candidates,observation,movie,decisions,films,now,aliasIndex,namesakes),provenance:{authority:'tmdb_detail',searchHit:searched,priorAlias:false,ownerReviewed:false,movieId:String(movie.id),runtime:movie.runtime??null,releaseYear:Number(String(movie.release_date||'').slice(0,4))||null,matchedTitle:candidate.normalizedTitle,programmeRunId:source.programmeRunId||null,...descriptionProvenance(gate)},scoring:{scorerVersion:score.scorerVersion,status:score.status,reason:score.reason,acceptedTmdbId:score.acceptedTmdbId??null},...ownerMarkerCarry(decisions[candidate.key])};
   }
   if(held&&decisions[candidate.key]?.status!=='verified')decisions[candidate.key]=descriptionRecheckKept(held);
   // A film is committed before its decision. A crash between writes is repaired by alias reuse.
   await persistDecisions();
  }catch(e){if(e?.name==='LeaseLostError')throw e;if(held&&finalTmdbError(e)){decisions[candidate.key]=descriptionRecheckKept(held);await persistDecisions();continue;}error=String(e.message).slice(0,120);retryAt=e.retryAt||new Date(Date.now()+60000).toISOString();break;}
 }
 // The catalog and its alias index serve only the lookups above. Released here, before the programme, the prediction
 // queue (which reads its own copy of the catalog) and the observation index allocate their own copies.
 films=null;aliasIndex.clear();knownTmdb.clear();
 const currentReport=await loadJSON(env,'programme.json');
 if(source.programmeRunId&&currentReport?.runId&&currentReport.runId!==source.programmeRunId){
  const changed={schemaVersion:2,stage:'partial',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched,tmdbCalls,added,remaining:source.items.filter(c=>discoveryReady(c,decisions[c.key],Date.now())).length,hotRemaining:null,error:null,retryAt:null,at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,programmeChanged:true,...VARIANT_DIAGNOSTIC};
  const changedOutcome={...changed,stage:'programme_changed',currentProgrammeRunId:currentReport.runId};
  await fence();await saveJSON(env,'epg/discovery-status.json',changed);if(checkpoint)await checkpoint(changedOutcome);await saveScorePreview(env,source,preview,fence);return changedOutcome;
 }
 try{await refreshPredictionQueue(env,currentReport||report,'resolver_checkpoint',{beforeWrite:fence});}catch(e){if(e?.name==='LeaseLostError')throw e;error=error||'prediction_queue_checkpoint: '+String(e.message).slice(0,100);}
 const persistedDecisions=error?await loadJSON(env,'epg/discovery-resolution.json')||{}:decisions,ready=source.items.filter(c=>resolutionActionability(c,persistedDecisions[c.key],Date.now())),summary={schemaVersion:2,stage:error?'partial':ready.length?'partial':'complete',startedAt,finishedAt:new Date().toISOString(),checked:checked+screenedOut+knownAliases,screenedOut,reused:knownAliases,touched,tmdbCalls,added,remaining:ready.length,hotRemaining:ready.filter(c=>candidateIsHot(c)).length,error,retryAt,at:new Date().toISOString(),programmeRunId:source.programmeRunId,hopId,...VARIANT_DIAGNOSTIC};
 await fence();await saveJSON(env,'epg/discovery-status.json',summary);if(checkpoint)await checkpoint(summary);await saveScorePreview(env,source,preview,fence);await saveObservationIndex(env,source,persistedDecisions,fence,{kind:'resolver_chunk',hopId});return summary;
}
async function discoveryDigest(text){const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));return Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');}
// Index records with the digest of each full decision (the record version the guarded action compares) and the revision
// of each shard (what the manifest names, so a reader can tell a torn index).
async function observationIndexShards(built,decisions){
 const shards=[];
 for(const records of built.shards){
  const items=[];
  for(const record of records)items.push({...record,decisionHash:await discoveryDigest(DiscoveryIndex.canonicalJson(decisions[record.key]))});
  shards.push({items,revision:await discoveryDigest(DiscoveryIndex.canonicalJson(items))});
 }
 return shards;
}
// Writes changed shards, then the manifest, each behind the fence. A shard object carries its revision in custom
// metadata; one whose stored revision already equals the new one is not rewritten (a manifest alone cannot tell, since a
// writer may have stopped between a shard and its manifest). The manifest names the etags of the resolution map and the
// generation ledger as they are now, so any later write to either makes the index stale for every reader.
async function observationShardPut(env,run,index,items,revision,options={}){
 const key=options.shardKey||DiscoveryIndex.observationIndexShardKey(run,index);
 const put={httpMetadata:{contentType:'application/json'},customMetadata:{revision}};
 if(options.onlyIf)put.onlyIf=options.onlyIf;
 return await env.BUCKET.put(key,JSON.stringify(DiscoveryIndex.observationShardDocument(run,index,items,revision)),put);
}
async function writeObservationIndex(env,run,shards,fence,fields,layout){
 const shardKey=layout?.shardKey||(index=>DiscoveryIndex.observationIndexShardKey(run,index));
 const manifestKey=layout?.manifestKey||DiscoveryIndex.observationIndexManifestKey(run);
 for(let index=0;index<shards.length;index++){
  const stored=await env.BUCKET.head(shardKey(index));
  if(stored?.customMetadata?.revision===shards[index].revision)continue;
  await fence();await observationShardPut(env,run,index,shards[index].items,shards[index].revision,{shardKey:shardKey(index)});
 }
 const [resolution,ledger]=await Promise.all([env.BUCKET.head('epg/discovery-resolution.json'),env.BUCKET.head(epgGenerationKey(run,'discovery-latest.json'))]);
 if(!resolution?.etag||!ledger?.etag)return {written:false,reason:'source_unread'};
 await fence();await saveJSON(env,manifestKey,DiscoveryIndex.observationIndexManifest({programmeRunId:run,writtenAt:new Date().toISOString(),...fields,sources:{resolutionEtag:resolution.etag,ledgerEtag:ledger.etag},shards:shards.map(shard=>({items:shard.items.length,revision:shard.revision}))}));
 return {written:true,reason:null};
}
// Two observation indexes of the chunk's generation, from the ledger and the decisions the chunk already holds in
// memory. The unresolved index is the current, unscreened observations that have a decision other than verified or
// excluded. The verified index is the current verified decisions, same generation fence and the same cap. Both are
// written after the checkpoint and the score preview, so a failure here never costs the chunk its progress: every
// error but a lost lease is swallowed, and a previous index whose etags no longer match is then read as stale. Owner
// reads use an index instead of the ledger and the resolution map.
async function saveObservationIndex(env,source,decisions,fence,writer){
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready)return {written:true,reason:null};
 }
 const run=source.programmeRunId||null;
 try{
  const generation=run?await publishedPointer(env):null;
  if(!run||generation?.phase!=='published'||generation.programmeRunId!==run)return {written:false,reason:'generation_not_published'};
  const now=Date.now(),unresolved=[],verified=[];let awaitingFirstLookup=0;
  for(const candidate of source.items){
   const decision=decisions[candidate.key];
   if(candidateActivity(candidate,now)!=='current'||screenedNonfilmReason(candidate,decision))continue;
   if(!decision){awaitingFirstLookup++;continue;}
   if(decision.status==='excluded_nonfilm')continue;
   if(decision.status==='verified')verified.push({candidate,decision});
   else unresolved.push({candidate,decision});
  }
  const built=DiscoveryIndex.buildObservationIndex({programmeRunId:run,entries:unresolved});
  if(built.error)return {written:false,reason:built.error};
  const verifiedBuilt=DiscoveryIndex.buildObservationIndex({programmeRunId:run,entries:verified,scope:DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE});
  if(verifiedBuilt.error)return {written:false,reason:verifiedBuilt.error};
  const shards=await observationIndexShards(built,decisions);
  const verifiedShards=await observationIndexShards(verifiedBuilt,decisions);
  const unresolvedWritten=await writeObservationIndex(env,run,shards,fence,{writer,coverage:built.coverage,counts:{...discoveryCounts(source.items,decisions,now),awaitingFirstLookup}});
  if(!unresolvedWritten.written)return unresolvedWritten;
  return await writeObservationIndex(env,run,verifiedShards,fence,{writer,coverage:verifiedBuilt.coverage,counts:null},{shardKey:index=>DiscoveryIndex.observationVerifiedShardKey(run,index),manifestKey:DiscoveryIndex.observationVerifiedManifestKey(run)});
 }catch(e){
  if(e?.name==='LeaseLostError')throw e;
  try{console.log(JSON.stringify({event:'discovery_observation_index',programmeRunId:diagnosticId(run),written:false,error:diagnosticErrorCode(e)}));}catch{}
  return {written:false,reason:'error'};
 }
}
// One request runs one chunk. A later HTTP request is not a new isolate; confirm the memory hypothesis in production after deploy. Do not schedule the next chunk with waitUntil.
const DISCOVERY_CHUNK_BUDGET=12;
function discoveryChunkBudget(){return DISCOVERY_CHUNK_BUDGET;}
const CONTINUATION_KEY='epg/resolver-continuation.json';
// AIR-151: read-only diagnostics of the continuation boundary. Every POST /api/sync/epg step and
// every discovery resolve request leaves one bounded entry (codes, counts, timestamps; no tokens,
// titles or payloads) so that "the call never arrived" and "the call arrived but saved no chunk"
// can be told apart from pipeline status. The same entry goes to the Worker log. Nothing here
// retries, dispatches or changes the resolver.
const CONTINUATION_DIAGNOSTICS_KEY='epg/resolver-continuation-diagnostics.json';
const CONTINUATION_DIAGNOSTICS_LIMIT=20;
// Closed vocabularies. A value outside its list is recorded as `other`; free text never enters an entry
// or a log line. Ids must be server-generated UUIDs, times must parse, counts must be finite numbers.
const DIAGNOSTIC_VOCABULARY={
 caller:['http','mcp','internal'],
 route:['/api/sync/metadata','/api/sync/epg','/api/enrichment/discovery/resolve'],
 runStage:['metadata','epg','seal','complete'],
 stage:['idle','paused','running','complete','error','busy','partial','programme_changed','awaiting_epg_discovery','backoff','missing_secret'],
 nextAction:['continue','wait','stop'],
 reason:['ledger_seal','epg_committed','scan_committed','busy','chunk_budget','backoff','programme_changed','idle','missing_secret','error','discovery_failed','orphaned','interrupted','delegated','discovery_conflict','discovery_fence','discovery_lease','discovery_unavailable','discovery_bounded','discovery_not_authoritative','discovery_incomplete'],
 errorName:['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError'],
};
function diagnosticCode(list,value,fallback='other'){return value==null?null:list.includes(value)?value:fallback;}
function diagnosticId(value){return typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)?value:null;}
function diagnosticTime(value){return typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value))?value:null;}
function diagnosticCount(value){return typeof value==='number'&&Number.isFinite(value)?value:null;}
// Allowlisted Discovery codes first (typed `error.code` / `Error(code)` message). Never copy cause text.
const TYPED_DISCOVERY_CODES=new Set(['discovery_unavailable','discovery_fence','discovery_lease','discovery_conflict','discovery_bounded','discovery_not_authoritative','discovery_incomplete']);
// AIR-881: an immutable plain copy of the Workflow meter, or null without one. Logged with the ORIGINAL chunk error so a later checkpoint failure (measured separately, with the live meter) cannot replace its totals.
function meterSnapshot(env){try{const meter=env&&env.discoveryStatementMeter;if(!meter||!Number.isFinite(meter.statements))return null;return Object.freeze({statements:meter.statements,batches:Number.isFinite(meter.batches)?meter.batches:0,requests:Number.isFinite(meter.requests)?meter.requests:0,uncounted:Number.isFinite(meter.uncounted)?meter.uncounted:0});}catch{return null;}}
const DIAGNOSTIC_OPS=new Set(['select','catalog','hydrate']);   // AIR-881: the three operations the `preflight` phase runs
const DIAGNOSTIC_FAILED_AT=new Set(['preflight','cheap_decision','cheap_admission','replay_assignment','availability_binding','candidate_admission','candidate_decision','candidate_assignment','revalidation','revalidation_assignment','final_checkpoint','preview']);
const DIAGNOSTIC_FAILURE_KIND=new Set(['unique_constraint','input_invariant','fence','other']);
function diagnosticErrorCode(error){
 const typed=typeof error?.code==='string'&&TYPED_DISCOVERY_CODES.has(error.code)?error.code:(typeof error?.message==='string'&&TYPED_DISCOVERY_CODES.has(error.message)?error.message:null);
 if(typed)return typed;
 const name=String(error?.name||''),message=String(error?.message||'');
 if(message==='wall_budget')return 'wall_budget';
 if(name==='AbortError'||name==='TimeoutError'||/timed? ?out/i.test(message))return 'timeout';
 if(/generation changed/i.test(message))return 'publish_conflict';
 if(/resolver is writing|lease lost/i.test(message))return 'resolver_busy';
 if(/\br2\b|bucket|storage|etag/i.test(message))return 'storage';
 if(/tmdb|fetch|http\s?\d{3}|upstream|network|socket|dns/i.test(message))return 'upstream';
 if(name==='SyntaxError'||/invalid|not found|required|unexpected/i.test(message))return 'invalid_input';
 return 'unknown';
}
function diagnosticFailureKind(error){
 if(DIAGNOSTIC_FAILURE_KIND.has(error?.failureKind))return error.failureKind;
 const code=diagnosticErrorCode(error);
 if(code==='discovery_fence')return 'fence';
 if(code==='discovery_conflict')return /UNIQUE constraint failed/i.test(String(error?.cause?.message||''))?'unique_constraint':'input_invariant';
 return 'other';
}
function diagnosticFailedAt(error,timings){
 if(DIAGNOSTIC_FAILED_AT.has(error?.failedAt))return error.failedAt;
 if(DIAGNOSTIC_FAILED_AT.has(timings?.failedAt))return timings.failedAt;
 return null;
}
function diagnosticFailureConstraint(error){
 return typeof error?.failureConstraint==='string'&&/^unique\.[a-z0-9_]+$/.test(error.failureConstraint)?error.failureConstraint:null;
}
function discoveryFailureFields(error,timings){
 const code=error==null||error===''?null:diagnosticErrorCode(typeof error==='object'?error:{message:String(error)});
 if(!code)return {error:null,failedAt:null,failureKind:null,failureConstraint:null};
 const source=typeof error==='object'&&error?error:{message:String(error)};
 return {error:code,failedAt:diagnosticFailedAt(source,timings),failureKind:diagnosticFailureKind(source),failureConstraint:diagnosticFailureConstraint(source)};
}
function diagnosticError(error){return {code:diagnosticErrorCode(error),name:diagnosticCode(DIAGNOSTIC_VOCABULARY.errorName,String(error?.name||'Error'),'Error')};}
// A continuation `reason` outside the vocabulary is the thrown message an error record kept; it is
// classified like an error, not copied.
function diagnosticReason(value){return value==null?null:DIAGNOSTIC_VOCABULARY.reason.includes(value)?value:diagnosticErrorCode({message:String(value)});}
function continuationSummary(record){return record&&typeof record==='object'?{stage:diagnosticCode(DIAGNOSTIC_VOCABULARY.stage,record.stage),reason:diagnosticReason(record.reason),remainingChunks:diagnosticCount(record.remainingChunks),programmeRunId:diagnosticId(record.programmeRunId),at:diagnosticTime(record.at),nextCatchUpAt:diagnosticTime(record.nextCatchUpAt),retryAt:diagnosticTime(record.retryAt),hopId:diagnosticId(record.hopId)}:null;}
function discoverySummary(contract){return contract&&typeof contract==='object'?{state:diagnosticCode(DIAGNOSTIC_VOCABULARY.stage,contract.state),nextAction:diagnosticCode(DIAGNOSTIC_VOCABULARY.nextAction,contract.nextAction),reason:diagnosticReason(contract.reason),remainingChunks:diagnosticCount(contract.remainingChunks),programmeRunId:diagnosticId(contract.programmeRunId),nextCatchUpAt:diagnosticTime(contract.nextCatchUpAt),retryAt:diagnosticTime(contract.retryAt)}:null;}
// The chunk's own wall clock, as bounded integers. `failedAt` names the phase that found the lease gone.
function diagnosticTimings(timings){
 if(!timings||typeof timings!=='object')return null;
 const out={};
 for(const field of ['preChunkMs','walkMs','pages','concurrency','renewals','firstRenewMs','cheapMs','tmdbMs','writeMaxMs','preCommitMs','statusMs','checkpointMs','totalMs','sinceStartMs'])if(Number.isFinite(timings[field]))out[field]=Math.max(0,Math.round(timings[field]));
 if(['heartbeat','tmdb','final','write','cheap_pass','preview',...DIAGNOSTIC_FAILED_AT].includes(timings.failedAt))out.failedAt=timings.failedAt;
 return Object.keys(out).length?out:null;
}
function chunkSummary(result){
 const failure=discoveryFailureFields(result.error==null||result.error===''?null:typeof result.error==='object'?result.error:{message:String(result.error),code:result.errorCode||result.code,failedAt:result.failedAt,failureKind:result.failureKind,failureConstraint:result.failureConstraint},result.timings);
 return {...(diagnosticTimings(result.timings)?{timings:diagnosticTimings(result.timings)}:{}),stage:diagnosticCode(DIAGNOSTIC_VOCABULARY.stage,result.stage),checked:diagnosticCount(result.checked),remaining:diagnosticCount(result.remaining),cheapRemaining:diagnosticCount(result.cheapRemaining),deferred:diagnosticCount(result.deferred),waitingRetry:diagnosticCount(result.waitingRetry),added:diagnosticCount(result.added),reused:diagnosticCount(result.reused),screenedOut:diagnosticCount(result.screenedOut),touched:diagnosticCount(result.touched),tmdbCalls:diagnosticCount(result.tmdbCalls),variantPending:typeof result.variantPending==='boolean'?result.variantPending:diagnosticCount(result.variantPending),retryAt:diagnosticTime(result.retryAt),programmeRunId:diagnosticId(result.programmeRunId),error:failure.error,failedAt:failure.failedAt,failureKind:failure.failureKind,failureConstraint:failure.failureConstraint,...(result.generationCollision||result.fenceRevalidation?{generationCollision:!!result.generationCollision,fenceRevalidation:!!result.fenceRevalidation,fenceCollisions:diagnosticCount(result.fenceCollisions),fenceCause:diagnosticCode(FENCE_CAUSES,result.fenceCause),fenceBasis:diagnosticCode(FENCE_BASES,result.fenceBasis),failedAt:diagnosticFailedAt({failedAt:result.failedAt},result.timings),failureKind:'fence'}:(result.fenceBasis?{fenceBasis:diagnosticCode(FENCE_BASES,result.fenceBasis)}:{})),...(result.availabilityRevalidation?{availabilityRevalidation:true,availabilityCollisions:diagnosticCount(result.availabilityCollisions),availabilityCause:diagnosticCode(FENCE_CAUSES,result.availabilityCause),availabilityBasis:diagnosticCode(FENCE_BASES,result.availabilityBasis)}:(result.availabilityBasis?{availabilityBasis:diagnosticCode(FENCE_BASES,result.availabilityBasis)}:{}))};
}
// One structured line per phase for Workers Logs; never throws.
function observeContinuation(step){try{console.log(JSON.stringify({event:'epg_continuation',...step}));}catch{}}
// A step entry. `runId` is kept only when it has the server-generated UUID shape; `runIdShape` says
// what the caller sent. `recorded` holds the result of each best-effort ring write: the stored entry
// carries only the writes before its own, the final log line carries all of them. Phases: `entered`,
// `checkpointed` (the discovery hop stored its checkpoint), then `completed` or `failed`.
function continuationStep(caller,route,runId){
 const id=diagnosticId(runId);
 return {id:crypto.randomUUID(),at:new Date().toISOString(),phase:'entered',caller:diagnosticCode(DIAGNOSTIC_VOCABULARY.caller,caller||'http','http'),route:diagnosticCode(DIAGNOSTIC_VOCABULARY.route,route),runId:id,runIdShape:runId==null?null:id?'uuid':'invalid',runStage:null,branch:null,httpStatus:null,discovery:null,checkpoint:null,diagnostic:{},error:null,durationMs:null,recorded:{entered:null,outcome:null}};
}
// Upserts the entry by id into a bounded ring (newest first). Best effort: a failed write never fails the step.
// The same write closes earlier entries that never received a terminal phase (see `interruptedStep`).
async function recordContinuationDiagnostic(env,entry){
 for(let attempt=0;attempt<2;attempt++){
  try{
   const object=await env.BUCKET.get(CONTINUATION_DIAGNOSTICS_KEY),current=object?await object.json():null,closed=[];
   const earlier=(Array.isArray(current?.recent)?current.recent:[]).filter(item=>item?.id!==entry.id).map(item=>{const next=interruptedStep(item,entry.at);if(next!==item)closed.push(next);return next;});
   const recent=[entry,...earlier].slice(0,CONTINUATION_DIAGNOSTICS_LIMIT);
   const saved=await env.BUCKET.put(CONTINUATION_DIAGNOSTICS_KEY,JSON.stringify({schemaVersion:1,updatedAt:entry.at,recent}),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
   if(saved!==null){for(const item of closed)observeContinuation({id:item.id,at:item.at,phase:item.phase,caller:item.caller,route:item.route,runId:item.runId,checkpoint:item.checkpoint??null,interruption:item.interruption});return true;}
  }catch{return false;}
 }
 return false;
}
// A step that is still `entered` or `checkpointed` long after it began has ended without its terminal phase: the
// invocation was killed (for example by the Workers memory limit) or its outcome write was lost. The Worker cannot
// tell which, so the entry is closed as `interrupted` with `cause: unknown`; it is not a proven error. `committed`
// says whether the step's discovery hop had stored its checkpoint before the end: true or false from a
// `checkpointed` entry, null (unknown) from an `entered` one. The platform outcome of the same invocation is found
// in Workers Logs through the step id of its `epg_continuation` lines.
const CONTINUATION_STEP_TERMINAL_MS=15*60000;
function interruptedStep(item,now){
 if(!item||!['entered','checkpointed'].includes(item.phase))return item;
 const began=Date.parse(item.at),at=Date.parse(now);
 if(!Number.isFinite(began)||!Number.isFinite(at)||at-began<CONTINUATION_STEP_TERMINAL_MS)return item;
 return {...item,phase:'interrupted',interruption:{lastPhase:item.phase,committed:item.phase==='checkpointed'?item.checkpoint?.owned===true:null,cause:'unknown',closedAt:diagnosticTime(now)}};
}
// The `entered` log line is the arrival evidence and goes out before any storage access; the ring write
// that follows is best effort and its result is kept in `recorded.entered`.
async function openContinuationStep(env,step,persist){observeContinuation(step);if(persist)step.recorded.entered=await recordContinuationDiagnostic(env,step);return step;}
// The step's discovery hop has stored its checkpoint. The entry records that before the hop's trailing writes (score
// preview, lease release, response), so an invocation that ends after this point is known to have
// committed its chunk although no response reached the caller. Best effort, never throws.
async function markContinuationCheckpoint(env,step,persist,committed){
 try{
  const {record,outcome}=committed,kept=outcome.saved?record:outcome.record;
  step.phase='checkpointed';
  step.checkpoint={hopId:diagnosticId(record?.hopId),owned:outcome.saved===true,write:outcome.saved?'saved':diagnosticCode(['other_hop','write_conflict'],outcome.reason),stage:diagnosticCode(DIAGNOSTIC_VOCABULARY.stage,kept?.stage),remainingChunks:diagnosticCount(kept?.remainingChunks)};
  if(persist)step.recorded.checkpoint=await recordContinuationDiagnostic(env,step);
  observeContinuation(step);
 }catch{}
}
// Outcome fields, then the outcome write, then the final log line carrying both write results.
async function closeContinuationStep(env,step,started,response,error,persist){
 step.durationMs=Date.now()-started;
 if(error){step.phase='failed';step.error=diagnosticError(error);step.httpStatus=step.httpStatus??502;}
 else{step.phase='completed';step.httpStatus=response?.status??step.httpStatus??null;}
 if(persist)step.recorded.outcome=await recordContinuationDiagnostic(env,step);
 observeContinuation(step);
}
function discoveryContract(record,override={}){
 const state=override.state||record?.stage||'idle';
 const reason=override.reason!==undefined?override.reason:record?.reason??null;
 const remainingChunks=override.remainingChunks!==undefined?override.remainingChunks:record?.remainingChunks??0;
 const retryAt=override.retryAt!==undefined?override.retryAt:record?.retryAt??null;
 const catchUpAt=override.nextCatchUpAt!==undefined?override.nextCatchUpAt:record?.nextCatchUpAt??null;
 let nextAction=override.nextAction;
 if(!nextAction){
  if(state==='busy'||reason==='chunk_budget'||reason==='backoff'||state==='error')nextAction='wait';
  else if(state==='complete'||['programme_changed','missing_secret','idle','interrupted'].includes(reason)||remainingChunks<=0)nextAction='stop';
  else nextAction='continue';
 }
 // nextCatchUpAt is the gate a `wait` must honor. nextScheduledRunAt stays on the wire as null: the Worker does
 // not know the ChatGPT Task registry, and Discovery catch-up is the Cloudflare Workflow, not that registry.
 const gate=nextAction==='wait'?(catchUpAt||nextCatchUpAt()):catchUpAt;
 return {state,remainingChunks,nextAction,reason:reason||null,at:override.at||record?.at||null,nextCatchUpAt:gate,nextScheduledRunAt:null,retryAt:retryAt||null,programmeRunId:override.programmeRunId!==undefined?override.programmeRunId:record?.programmeRunId??null};
}
function continuationDecision(current,now){
 if(!current)return {run:true,budget:DISCOVERY_CHUNK_BUDGET};
 const due=Date.parse(current.retryAt||current.nextCatchUpAt||0),chunks=Number.isInteger(current.remainingChunks)?current.remainingChunks:0;
 if(current.stage==='complete'||['programme_changed','missing_secret','idle','interrupted'].includes(current.reason))return {run:false,contract:discoveryContract(current,{nextAction:'stop'})};
 if(current.reason==='chunk_budget'||current.reason==='backoff'||current.stage==='error'||current.retryAt){
  if(due>now)return {run:false,contract:discoveryContract(current,{nextAction:'wait',reason:current.reason||(current.stage==='error'?'error':'backoff')})};
  return {run:true,budget:current.reason==='chunk_budget'?DISCOVERY_CHUNK_BUDGET:Math.max(chunks,1)};
 }
 // AIR-154: a running record is resumed with the budget its hop still had. continuationHealth has already
 // settled the record when that hop's chunk finished, so a completed chunk is never counted twice.
 if(current.stage==='running')return {run:true,budget:Math.min(DISCOVERY_CHUNK_BUDGET,Math.max(1,chunks))};
 if(current.stage==='scheduled')return {run:true,budget:Math.min(DISCOVERY_CHUNK_BUDGET,(Number.isInteger(current.remainingChunks)?current.remainingChunks:DISCOVERY_CHUNK_BUDGET-1)+1)};
 if(current.stage==='paused'&&chunks>0)return {run:true,budget:chunks};
 return {run:false,contract:discoveryContract(current,{nextAction:'stop'})};
}
// AIR-154: continuation reads carry the object etag so that every write below is a compare-and-swap.
// A hop that lost the record (another hop replaced it, or the record moved while this call waited for
// the lease) never overwrites the newer checkpoint.
// `etag` is the precondition for the next write: the object's etag, `null` for a missing object (the write
// then requires absence), or `undefined` when the store returned an object without an etag (no
// precondition is possible, so the write is plain; R2 always supplies one).
async function readContinuation(env){
 if(typeof DiscoveryAuthority!=='undefined'){const routed=await DiscoveryAuthority.readContinuation(env);if(routed.handled)return {record:routed.record,etag:routed.etag};}
 const object=await env.BUCKET.get(CONTINUATION_KEY);return {record:object?await object.json():null,etag:object?(object.etag||undefined):null};
}
async function replaceContinuation(env,record,etag,options){
 if(typeof DiscoveryAuthority!=='undefined'){const routed=await DiscoveryAuthority.writeContinuation(env,record,etag,options);if(routed.handled)return routed.saved===true;if(options?.recoveryPins)return false;}
 else if(options?.recoveryPins)return false;
 const saved=await env.BUCKET.put(CONTINUATION_KEY,JSON.stringify(record),{httpMetadata:{contentType:'application/json'},...(etag===undefined?{}:{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}})});return saved!==null;
}
// Writes the hop's checkpoint only while the record still names that hop. The result says whether the
// write happened: `saved: false` with `reason: other_hop` when another hop owns the record, or
// `reason: write_conflict` when both conditional writes were rejected; the caller must not report
// an unsaved checkpoint as stored.
async function saveOwnedContinuation(env,hopId,record){
 let current=await readContinuation(env);
 for(let attempt=0;attempt<2;attempt++){
  if(current.record&&current.record.hopId!==hopId)return {saved:false,reason:'other_hop',record:current.record};
  if(await replaceContinuation(env,record,current.etag))return {saved:true,reason:null,record};
  current=await readContinuation(env);
 }
 if(current.record&&current.record.hopId!==hopId)return {saved:false,reason:'other_hop',record:current.record};
 return {saved:false,reason:'write_conflict',record:current.record};
}
// A `running` record is a live writer only while the resolver lease it named is unexpired. Afterwards it
// is an orphan: its hop did not reach its checkpoint. The most likely cause is an interrupted invocation
// (a thrown handler normally leaves an `error` record) between the status write and the checkpoint write,
// which is the very next write; a failure of the checkpoint write itself leaves the same picture, so the
// cause of any one orphan is an inference, not a proven fact. The lease release, the score preview, the
// diagnostics ring and the response all come after the checkpoint, so an end during them
// leaves a settled record, not an orphan. Whether the hop's chunk finished is read from
// the persisted discovery status, and only when that status names the same hop (`hopId`), the same
// programme generation and a start after the record was opened: the status object is shared, so a
// newer status from another hop or an unmarked status must not be attributed to this hop. In that case
// the chunk is simply run again with the budget the hop had; its decisions are idempotent.
// `interruptions` counts the hops of the series that ended before their checkpoint, one after another. A hop resumed
// from such an orphan carries the count in its `running` record; a stored checkpoint drops it. When resuming
// would make it reach DISCOVERY_INTERRUPTION_LIMIT the series fails closed instead (`interrupted`, stop): a chunk
// that kills its invocation every time is not run again by the schedule. Only a new EPG generation or an explicit
// owner-forced resolve starts it again.
const CONTINUATION_HEALTH=['idle','settled','live','orphaned'];
const DISCOVERY_INTERRUPTION_LIMIT=2;
const continuationInterruptions=record=>Number.isInteger(record?.interruptions)&&record.interruptions>0?record.interruptions:0;
function continuationHealth(record,lease,last,now,published){
 const hopId=diagnosticId(record?.hopId);
 if(!record||record.stage!=='running')return {status:record?'settled':'idle',hopId,lease:null,leaseHop:null,leaseExpiresAt:null,chunkCompleted:null,resumeBudget:null,generationConflict:null,interruptions:null};
 const live=!!lease&&lease.expiresAt>now,leaseHop=lease?(lease.id===record.hopId?'same':'other'):null;
 const leaseExpiresAt=Number.isFinite(lease?.expiresAt)&&lease.expiresAt>0?new Date(lease.expiresAt).toISOString():null;
 const generationConflict=!!(published&&record.programmeRunId&&published!==record.programmeRunId);
 const interruptions=continuationInterruptions(record);
 if(live)return {status:'live',hopId,lease:'live',leaseHop,leaseExpiresAt,chunkCompleted:null,resumeBudget:null,generationConflict,interruptions};
 const openedAt=Date.parse(record.at||''),startedAt=Date.parse(last?.startedAt||'');
 const chunkCompleted=typeof last?.finishedAt==='string'&&!!record.hopId&&last.hopId===record.hopId&&!!record.programmeRunId&&last.programmeRunId===record.programmeRunId&&(!published||published===record.programmeRunId)&&Number.isFinite(openedAt)&&Number.isFinite(startedAt)&&startedAt>=openedAt;
 const budget=Math.min(DISCOVERY_CHUNK_BUDGET,Math.max(1,Number.isInteger(record.remainingChunks)?record.remainingChunks:1));
 return {status:'orphaned',hopId,lease:lease?'expired':'none',leaseHop,leaseExpiresAt,chunkCompleted,resumeBudget:chunkCompleted?budget-1:budget,generationConflict,interruptions,failClosed:!chunkCompleted&&interruptions+1>=DISCOVERY_INTERRUPTION_LIMIT};
}
function healthSummary(health){return {status:diagnosticCode(CONTINUATION_HEALTH,health.status),hopId:health.hopId,lease:diagnosticCode(['live','expired','none'],health.lease),leaseHop:diagnosticCode(['same','other'],health.leaseHop),leaseExpiresAt:diagnosticTime(health.leaseExpiresAt),chunkCompleted:typeof health.chunkCompleted==='boolean'?health.chunkCompleted:null,resumeBudget:diagnosticCount(health.resumeBudget),generationConflict:typeof health.generationConflict==='boolean'?health.generationConflict:null,interruptions:diagnosticCount(health.interruptions)};}
// What the discovery contract says about a running record: wait for a live writer until its lease expires,
// continue (one explicit call settles or resumes it) when the writer is gone, stop when resuming would fail closed.
function runningOverride(health){
 if(health.status==='orphaned'&&health.failClosed)return {state:'running',reason:'interrupted',nextAction:'stop',remainingChunks:health.resumeBudget,nextCatchUpAt:null};
 if(health.status==='live')return {state:'running',reason:'busy',nextAction:'wait',nextCatchUpAt:health.leaseExpiresAt||nextCatchUpAt()};
 if(health.status==='orphaned')return {state:'running',reason:'orphaned',nextAction:'continue',remainingChunks:health.resumeBudget,nextCatchUpAt:null};
 return {};
}
// The checkpoint a hop writes after its chunk, from the chunk result and the budget the hop had.
function continuationAfterChunk(result,budget,hopId,at,programmeRunId){
 if(result.stage==='programme_changed')return {stage:'paused',reason:'programme_changed',at,hopId,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:result.programmeRunId||null};
 if(result.stage==='awaiting_epg_discovery')return {stage:'paused',reason:'idle',at,hopId,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:programmeRunId??null};
 if(result.stage==='error'){
  const failure=discoveryFailureFields(typeof result.error==='object'?result.error:{message:String(result.error||'discovery_failed'),code:result.error,failedAt:result.failedAt,failureKind:result.failureKind,failureConstraint:result.failureConstraint},result.timings);
  const typed=TYPED_DISCOVERY_CODES.has(failure.error);
  return {stage:'error',reason:typed?failure.error:String(result.error||'discovery_failed'),at,hopId,remainingChunks:budget,nextCatchUpAt:nextCatchUpAt(),retryAt:null,programmeRunId:programmeRunId??null,failedAt:typed?failure.failedAt:null,failureKind:typed?failure.failureKind:null,failureConstraint:typed?failure.failureConstraint:null,...(result.fenceBasis?{fenceBasis:diagnosticCode(FENCE_BASES,result.fenceBasis)}:{}),...(result.availabilityBasis?{availabilityBasis:diagnosticCode(FENCE_BASES,result.availabilityBasis)}:{})};
 }
 const budgetReceipt=result.error==='wall_budget'&&result.receiptAfter&&typeof result.receiptAfter==='object';
 if(!budgetReceipt&&(result.stage==='backoff'||result.retryAt&&!result.checked))return {stage:'paused',reason:'backoff',at,hopId,remainingChunks:budget,nextCatchUpAt:result.retryAt||nextCatchUpAt(),retryAt:result.retryAt||null,programmeRunId:result.programmeRunId??programmeRunId??null,...(result.fenceCollisions?{fenceCollisions:result.fenceCollisions,fenceFailedAt:diagnosticFailedAt({failedAt:result.failedAt}),fenceCause:diagnosticCode(FENCE_CAUSES,result.fenceCause),fenceBasis:diagnosticCode(FENCE_BASES,result.fenceBasis)}:{}),...(result.availabilityCollisions?{availabilityCollisions:result.availabilityCollisions,availabilityFailedAt:diagnosticFailedAt({failedAt:result.failedAt}),availabilityCause:diagnosticCode(FENCE_CAUSES,result.availabilityCause),availabilityBasis:diagnosticCode(FENCE_BASES,result.availabilityBasis)}:{})};
 if(!budgetReceipt&&result.retryAt)return {stage:'paused',reason:'backoff',at,hopId,remainingChunks:Math.max(0,budget-1),nextCatchUpAt:result.retryAt,retryAt:result.retryAt,programmeRunId:result.programmeRunId??null};
 if(result.remaining===0&&!(result.cheapRemaining>0)&&!(result.deferred>0)&&!(result.waitingRetry>0)&&!result.legacyPending&&!result.lapPending&&!result.error&&result.receiptAfter==null)return {stage:'complete',reason:null,at,hopId,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:result.programmeRunId??null};
 if(budget<=1)return {stage:'paused',reason:'chunk_budget',at,hopId,remainingChunks:0,nextCatchUpAt:nextCatchUpAt(),retryAt:null,programmeRunId:result.programmeRunId??null};
 return {stage:'paused',reason:null,at,hopId,remainingChunks:budget-1,nextCatchUpAt:null,retryAt:null,programmeRunId:result.programmeRunId??null};
}
const busyOutcome=(record,trace,nextCatchUp)=>({stage:'busy',checked:0,remaining:null,discovery:discoveryContract(record,{state:'busy',nextAction:'wait',reason:'busy',nextCatchUpAt:nextCatchUp||nextCatchUpAt()}),diagnostic:trace});
// Opens the discovery series for a committed generation. The record names that generation so that a later
// call can tell a checkpoint of the published generation from one left behind by an earlier generation.
// The write is fenced three ways: a request for a generation that is no longer the published one is
// refused (a commit that paused after its programme write and resumed after a newer publication must
// not roll the newer series back); a stored series of the same generation is kept with its progress (a
// re-entered commit is idempotent, only its `programme_changed` artefact is replaced); a live writer keeps
// its `running` record (its own checkpoint pins the generation it read). The write itself is a
// compare-and-swap against the record read here; a concurrent writer wins. The returned contract is
// always that of the record left in place.
async function queueDiscovery(env,reason,programmeRunId=null){
 const now=Date.now(),record={stage:'paused',reason,at:new Date(now).toISOString(),hopId:null,remainingChunks:DISCOVERY_CHUNK_BUDGET,nextCatchUpAt:null,retryAt:null,programmeRunId:programmeRunId||null};
 const [stored,lease,generation]=await Promise.all([readContinuation(env),loadJSON(env,DISCOVERY_LEASE_KEY),loadJSON(env,EPG_GENERATION_KEY)]);
 const published=generation?.phase==='published'?generation.programmeRunId||null:null,current=stored.record;
 const kept=()=>current?discoveryContract(current,current.stage==='running'?runningOverride(continuationHealth(current,lease,null,now,published)):{}):discoveryContract(record,{nextAction:'continue'});
 if(programmeRunId&&published&&programmeRunId!==published)return kept();
 if(current?.stage==='running'&&lease?.expiresAt>now)return kept();
 if(programmeRunId&&current?.programmeRunId===programmeRunId&&current.reason!=='programme_changed')return kept();
 if(await replaceContinuation(env,record,stored.etag))return discoveryContract(record,{nextAction:'continue'});
 const after=(await readContinuation(env)).record;return after?discoveryContract(after):discoveryContract(record,{nextAction:'continue'});
}
// Whether the stored checkpoint belongs to the published generation. A record pinned to another generation
// (an orphan, a finished or paused series, a programme-changed stop) or a `programme_changed` record of the
// published generation itself (written while the publication was still copying) is superseded by a new
// series for the published generation once that generation is in place: the pointer names it and the shared
// programme already carries it (`recover`). Until the copy has landed nothing is replaced (`pending`). A live
// writer is never superseded, and a record without a generation pin cannot be judged and is left alone.
function generationHandoff(record,health,published,report){
 if(!published||!record||health.status==='live')return null;
 const other=!!record.programmeRunId&&record.programmeRunId!==published,contradictory=record.reason==='programme_changed'&&record.programmeRunId===published;
 if(!other&&!contradictory)return null;
 return report?.runId===published?'recover':'pending';
}
// A paused/interrupted series is a stop for every ordinary step, including the hourly task. This gate is the
// separate owner confirm (`recovery: 'interrupted'`). It reads the stored facts and returns a verdict. It does
// not write, take a lease, or treat `force` as permission. A missing or contradictory checkpoint is
// `owner_investigation`: the caller must not guess.
// ADR 0261: the one shape the dedicated D1 evidence additionally evaluates. A status of the record's own generation, written by another hop, with no finished stamp
// (a present but empty or non-string `finishedAt` counts as not finished here, so the evidence refuses it as malformed instead of treating it as absent).
function sameGenerationCandidate(record,status){
 // A finished stamp that parses is the legacy `prior_settled` shape. Absent, empty, non-string or unparseable stamps are malformed same-generation input for the dedicated evidence
 // (it refuses them, with a validated witness, and never admits them).
 const parseableFinish=typeof status?.finishedAt==='string'&&!!status.finishedAt&&Number.isFinite(Date.parse(status.finishedAt));
 return !!record&&!!status&&typeof status.programmeRunId==='string'&&!!status.programmeRunId&&status.programmeRunId===record.programmeRunId&&typeof status.hopId==='string'&&!!status.hopId&&status.hopId!==record.hopId&&!parseableFinish;
}
function interruptedCheckpointProof(record,status,diagnostics,priorGeneration){
 if(!status||typeof status!=='object'||Array.isArray(status))return {ok:false,cause:'status_missing'};
 if(typeof status.hopId!=='string'||!status.hopId)return {ok:false,cause:'status_unattributed'};
 const priorShape=typeof status.programmeRunId==='string'&&!!status.programmeRunId&&status.programmeRunId!==record.programmeRunId;
 // ADR 0251: a status of an earlier published generation is evaluated ONLY by the dedicated evidence of the recovery-proof snapshot, supplied
 // by the caller that has an admission context. Without it the legacy refusal stands, unchanged.
 if(priorShape){if(!priorGeneration)return {ok:false,cause:'status_generation'};if(!priorGeneration.ok)return {ok:false,cause:priorGeneration.cause};}
 const sameHop=status.hopId===record.hopId,finished=typeof status.finishedAt==='string'&&!!status.finishedAt;
 // ADR 0261: a same-generation foreign UNFINISHED status is no veto of its own. Under D1 authority a caller that has an admission context passes the dedicated evidence
 // (the same coherent snapshot as the prior-generation shape), which decides; without it, or for any other foreign unfinished status, the refusal stands unchanged.
 let sameGenerationUnfinished=false;
 const sgCandidate=!sameHop&&!priorShape&&!!priorGeneration&&sameGenerationCandidate(record,status);
 if(!sameHop&&(!finished||sgCandidate)){
  if(sgCandidate){
   if(!priorGeneration.ok)return {ok:false,cause:priorGeneration.cause};
   if(priorGeneration.shape!=='same_generation_unfinished')return {ok:false,cause:'status_other_hop'};
   sameGenerationUnfinished=true;
  }
  else return {ok:false,cause:'status_other_hop'};
 }
 if(sameHop&&finished)return {ok:false,cause:'status_finished'};
 if(!sameHop&&!priorShape&&!sameGenerationUnfinished){
  // ADR 0250: the prior-settled shape needs POSITIVE attribution, not the absence of a
  // contradiction. The status must name this record's generation, its finish must be a real timestamp
  // no later than the interrupted record's own time, and its start (when present) must not follow its
  // finish. Anything malformed, newer or unattributed is refused here, before the claim check below.
  if(typeof record.hopId!=='string'||!record.hopId)return {ok:false,cause:'status_other_hop'};
  if(typeof status.programmeRunId!=='string'||status.programmeRunId!==record.programmeRunId)return {ok:false,cause:'status_generation'};
  const finishedAt=Date.parse(status.finishedAt),recordAt=Date.parse(record.at||'');
  if(!Number.isFinite(finishedAt)||!Number.isFinite(recordAt)||finishedAt>recordAt)return {ok:false,cause:'status_malformed'};
  if(status.startedAt!==undefined&&status.startedAt!==null){const startedAt=typeof status.startedAt==='string'?Date.parse(status.startedAt):NaN;if(!Number.isFinite(startedAt)||startedAt>finishedAt)return {ok:false,cause:'status_malformed'};}
 }
 const recent=diagnostics&&typeof diagnostics==='object'&&!Array.isArray(diagnostics)&&Array.isArray(diagnostics.recent)?diagnostics.recent:null;
 if(diagnostics!=null&&recent==null)return {ok:false,cause:'diagnostics_malformed'};
 const claimed=(recent||[]).some(item=>item?.checkpoint?.hopId===record.hopId&&(item?.interruption?.committed===true||item?.phase==='checkpointed'&&item?.checkpoint?.owned===true));
 if(claimed)return {ok:false,cause:'checkpoint_claimed'};
 // AIR-880: the hop-marked cheap_pass status is written by the chunk ONLY when its cheap-pass condition
 // (selected items/touches and time/headroom) held, and the chunk continued to TMDB/revalidation
 // either way; per-candidate replay runs after that status. A prior hop's settled status therefore
 // does NOT bound the dying hop to pre-status writes. The safety of rerunning is the ordinary
 // orphan-resume contract, unchanged: every write before a checkpoint is fenced by lease and
 // generation and keyed idempotently (decisions by observation key with the previous-hash fence,
 // canonical admissions resolve-or-create by identity, replay slots by key), so the next hop reads
 // the committed rows back and continues — the same rerun an orphan with interruptions below the
 // limit already gets with no status proof at all. What this shape adds over that automatic resume
 // is only the fail-closed context (two deaths) plus the recovery hop's own bound: it carries
 // interruptions one below the limit, so a further death stops the series again instead of resuming
 // itself, and four deaths quarantine it. An UNFINISHED status of another hop stays refused: that
 // hop may have died after its status write with its own commit sequence in flight.
 if(sameGenerationUnfinished)return {ok:true,proof:'same_generation_unfinished',pins:priorGeneration.pins};
 if(priorShape)return {ok:true,proof:'prior_generation_settled',pins:priorGeneration.pins};
 if(!sameHop)return {ok:true,proof:'prior_settled'};
 return {ok:true,proof:status.checkpoint==='cheap_pass'?'cheap_pass':'partial'};
}
// ADR 0251: the evidence predicate of `prior_generation_settled`, a pure function of ONE recovery-proof snapshot (decision 2) and the
// admission context (decision 3). `C` is the interrupted record's generation, `P` the generation the stored status names. A missing, malformed,
// unattributed or contradictory fact refuses with its own cause; nothing here reads R2 or any earlier separate read of the same record.
// `admission`: {kind, now, owner?:{instanceId,series}, leaseId?}, kind one of held | reconcile | gate | advance_pre | advance_post | report.
const PRIOR_GENERATION_TRANSIENT=new Map([['lease_live','lease_live'],['lease_lost','lease_live'],['continuation_changed','backoff'],['workflow_state','backoff'],['not_owner','backoff'],['backoff','backoff'],['status_generation','backoff'],['generation_mismatch','backoff']]);
const PRIOR_GENERATION_KINDS=new Set(['held','reconcile','gate','advance_pre','advance_post','report']);
// ADR 0261 decision 3a: the write witness of a positively evaluated STABLE refusal. It is returned separately from eligibility and only when the snapshot attributes
// the interrupted checkpoint (the continuation, workflow, pointer and authority are readable and name the evaluated identity). The refusal write carries it as the
// pins of the same fenced batch, so a hold is never installed on a revision that was not evaluated. Transient causes carry none (they are never holds).
// The witness carries NO `owner` pin: that pin re-reads the Workflow row after the record write inside the same batch and requires no hold, which a hold-writing refusal can never
// satisfy. The evaluated Workflow revision (compare-and-swapped) already fixes the owner, hold and quarantine state the evidence validated.
function recoveryWitness(snapshot,record,admission){
 if(!snapshot||snapshot.handled!==true||(Array.isArray(snapshot.unreadable)&&snapshot.unreadable.length)||!admission)return null;
 const C=record?.programmeRunId,authority=snapshot.authority,pointer=snapshot.pointer,continuation=snapshot.continuation,workflow=snapshot.workflow,kind=admission.kind;
 const now=Number.isFinite(admission.now)?admission.now:Date.now();
 if(typeof C!=='string'||!C||kind==='report'||!PRIOR_GENERATION_KINDS.has(kind))return null;
 // Authority and pointer: the evaluated generation, open D1, an idle or committed transfer; never a loading or unknown authority.
 if(!authority||(authority.transfer!=='idle'&&authority.transfer!=='committed')||!pointer||pointer.mode!=='d1'||pointer.cutover!=='open'||pointer.programmeRunId!==C||authority.publishedProgrammeRunId!==C||authority.programmeRunId!==C||!Number.isInteger(authority.generation)||!Number.isInteger(pointer.generation))return null;
 // Continuation: the interrupted record itself, by stage, reason, hop, time and interruption count.
 const stored=continuation?.record;
 if(!stored||stored.stage!=='paused'||stored.reason!=='interrupted'||stored.programmeRunId!==C||continuation.programmeRunId!==C||!Number.isInteger(continuation.revision)||typeof stored.hopId!=='string'||!stored.hopId||stored.hopId!==record.hopId||stored.at!==record.at||(stored.interruptions??null)!==(record.interruptions??null))return null;
 // Workflow: row and payload name the same instance and series, the generation, and an admissible hold/quarantine state for the context.
 if(!workflow?.record||workflow.programmeRunId!==C||workflow.record.programmeRunId!==C||workflow.record.instanceId!==workflow.instanceId||(workflow.record.series??null)!==workflow.series||!Number.isInteger(workflow.revision))return null;
 const recovery=workflow.record.recovery;
 if(recovery?.quarantined)return null;
 const owned=kind==='gate'||kind==='advance_pre'||kind==='advance_post',owner=admission.owner;
 // The context's checkpoint note and, for the owned contexts, the recovery delay are validated here too, before any stable refusal can be witnessed: a moved note or a delay armed by
 // a same-owner writer since the caller's read is context contention, never a malformed status to hold.
 const noted=recovery?.checkpoint,matchesNote=!!noted&&noted.hopId===stored.hopId&&(Number.isInteger(noted.interruptions)?noted.interruptions:0)===(stored.interruptions??0)&&noted.at===stored.at;
 if(owned){const due=Date.parse(recovery?.dueAt||'');if(Number.isFinite(due)&&due>now)return null;}
 if(kind==='held'&&!matchesNote)return null;
 if(kind==='reconcile'&&noted&&!matchesNote)return null;
 if(owned){
  if(!owner||typeof owner.instanceId!=='string'||!owner.instanceId||!Number.isInteger(owner.series))return null;
  if(workflow.record.instanceId!==owner.instanceId||(workflow.record.series??0)!==owner.series)return null;
  const phase=workflow.record.phase;
  if(!(phase==='starting'||phase==='running'||phase==='waiting'&&workflow.record.reason==='busy')||recovery?.hold)return null;
 }
 else if(kind==='reconcile'){if(recovery?.hold)return null;}
 else if(kind==='held'){if(workflow.record.phase!=='stopped'||workflow.record.reason!=='interrupted'||!recovery?.hold)return null;}
 // Lease: a valid singleton, free for the pre-lease contexts and exactly the acquired lease for the post-lease one.
 if(snapshot.leaseValid!==true)return null;
 const lease=snapshot.lease,live=!!lease&&lease.expiresAt>now;
 if(kind==='advance_post'){if(!lease||lease.id!==admission.leaseId||!(lease.expiresAt>now))return null;}
 else if(live)return null;
 return {generation:authority.generation,pointer:{programmeRunId:pointer.programmeRunId,generation:pointer.generation},workflowRevision:workflow.revision,continuationRevision:continuation.revision,...(kind==='advance_post'?{leaseId:admission.leaseId}:{noLiveLease:true})};
}
function priorGenerationEvidence(snapshot,record,admission){
 const witness=recoveryWitness(snapshot,record,admission);
 const refuse=cause=>({ok:false,cause,...(witness&&!PRIOR_GENERATION_TRANSIENT.has(cause)&&cause!=='status_generation'&&cause!=='generation_mismatch'?{witness}:{})});
 if(!admission||!PRIOR_GENERATION_KINDS.has(admission.kind))return refuse('status_generation');
 if(!snapshot||snapshot.handled!==true)return refuse('status_generation');
 if(Array.isArray(snapshot.unreadable)&&snapshot.unreadable.length)return refuse('snapshot_unreadable');
 const now=Number.isFinite(admission.now)?admission.now:Date.now(),C=record?.programmeRunId,authority=snapshot.authority,pointer=snapshot.pointer;
 if(typeof C!=='string'||!C)return refuse('generation_mismatch');
 if(!authority||authority.transfer!=='idle'&&authority.transfer!=='committed')return refuse('authority_unavailable');
 if(!pointer||pointer.mode!=='d1'||pointer.cutover!=='open'||pointer.programmeRunId!==C||authority.publishedProgrammeRunId!==C||authority.programmeRunId!==C)return refuse('generation_mismatch');
 const status=snapshot.status,checkpoint=snapshot.checkpoint,continuation=snapshot.continuation,workflow=snapshot.workflow;
 if(!status?.record||typeof status.record!=='object'||!checkpoint?.record||typeof checkpoint.record!=='object')return refuse('status_missing');
 const P=status.programmeRunId;
 if(typeof P!=='string'||!P)return refuse('status_generation');
 // ADR 0261: P = C is the same-generation shape. A FINISHED status naming C belongs to the legacy branches (it can only reach this function as drift between the
 // legacy pre-read and this snapshot, which keeps its old, transient `status_generation` answer).
 const sameGeneration=P===C;
 if(sameGeneration){const stamp=status.record.finishedAt;if(typeof stamp==='string'&&stamp&&Number.isFinite(Date.parse(stamp)))return refuse('status_generation');}
 if(status.record.programmeRunId!==P||checkpoint.programmeRunId!==P||checkpoint.record.programmeRunId!==P||typeof status.record.hopId!=='string'||!status.record.hopId||checkpoint.hopId!==status.record.hopId||checkpoint.record.hopId!==status.record.hopId||typeof snapshot.statusText!=='string'||snapshot.statusText!==checkpoint.text)return refuse('status_checkpoint_disagree');
 const prior=snapshot.prior,current=snapshot.current;
 if(!current||current.programmeRunId!==C||current.phase!=='published')return refuse('current_unpublished');
 const at=value=>typeof value==='string'?Date.parse(value):NaN;
 if(!sameGeneration&&(!prior||prior.programmeRunId!==P||prior.phase!=='published'))return refuse('status_generation_unpublished');
 if(sameGeneration){
  // ADR 0261 decision 1: the same-generation foreign unfinished status. The run id equality is the attribution; the publication stamps of C are NOT used to order the status
  // (no P < C predicate). No minimum age and no wall-clock wait is required: the status must simply not postdate the interruption it is evaluated against.
  const currentPublished=at(current.publishedAt),currentCreated=at(current.createdAt);
  if(![currentPublished,currentCreated].every(Number.isFinite))return refuse('publication_unparseable');
  if(currentCreated<currentPublished)return refuse('publication_contradictory');
  if(status.record.finishedAt!=null)return refuse('status_malformed');
  if(status.record.checkpoint!=='cheap_pass')return refuse('status_other_hop');
  if(status.record.hopId===record.hopId)return refuse('status_same_hop');
  const startedAt=at(status.record.startedAt),recordAt=at(record.at);
  if(!Number.isFinite(startedAt)||!Number.isFinite(recordAt)||startedAt>recordAt||startedAt>now)return refuse('status_malformed');
  if(recordAt<currentCreated)return refuse('record_before_publication');
 }
 else{
 const priorPublished=at(prior.publishedAt),priorCreated=at(prior.createdAt),currentPublished=at(current.publishedAt),currentCreated=at(current.createdAt);
 if(![priorPublished,priorCreated,currentPublished,currentCreated].every(Number.isFinite))return refuse('publication_unparseable');
 if(!(priorPublished<currentPublished&&priorCreated<currentCreated))return refuse('publication_order');
 if(currentCreated<currentPublished)return refuse('publication_contradictory');
 const finishedAt=at(status.record.finishedAt),startedAt=status.record.startedAt==null?null:at(status.record.startedAt);
 if(!Number.isFinite(finishedAt)||startedAt!==null&&(!Number.isFinite(startedAt)||startedAt>finishedAt))return refuse('status_malformed');
 if(status.record.hopId===record.hopId)return refuse('status_finished');
 if(finishedAt>Math.min(currentPublished,currentCreated))return refuse('status_after_publication');
 const recordAt=at(record.at);
 if(!Number.isFinite(recordAt)||recordAt<currentCreated)return refuse('record_before_publication');
 }
 // The continuation is read in the same snapshot; the caller's earlier read must describe the same hop.
 const stored=continuation?.record;
 if(!stored||stored.stage!=='paused'||stored.reason!=='interrupted'||stored.programmeRunId!==C||continuation.programmeRunId!==C)return refuse('continuation_changed');
 // The hop identity of the dying record must be a real, nonempty value in BOTH reads, and its interruption identity well formed; two missing values are not equal.
 if(typeof stored.hopId!=='string'||!stored.hopId||typeof record.hopId!=='string'||!record.hopId)return refuse('continuation_malformed');
 if(!Number.isFinite(Date.parse(stored.at||''))||!(stored.interruptions===undefined||Number.isInteger(stored.interruptions)&&stored.interruptions>=0))return refuse('continuation_malformed');
 if(stored.hopId!==record.hopId||stored.at!==record.at||(stored.interruptions??null)!==(record.interruptions??null))return refuse('continuation_changed');
 if(!workflow?.record||workflow.record.programmeRunId!==C||workflow.programmeRunId!==C||workflow.record.instanceId!==workflow.instanceId||(workflow.record.series??null)!==workflow.series)return refuse('workflow_mismatch');
 const recovery=workflow.record.recovery,hold=!!recovery?.hold,quarantined=!!recovery?.quarantined,lease=snapshot.lease,kind=admission.kind;
 // A missing or malformed lease singleton is never read as a free lease. The report-only kind reports the EVIDENCE and applies no admission condition.
 if(kind!=='report'&&snapshot.leaseValid!==true)return refuse('lease_malformed');
 const live=lease&&lease.expiresAt>now;
 const noted=recovery?.checkpoint,matchesNote=!!noted&&noted.hopId===stored.hopId&&(Number.isInteger(noted.interruptions)?noted.interruptions:0)===(stored.interruptions??0)&&noted.at===stored.at;
 if(kind!=='report'&&quarantined)return refuse('quarantined');
 if(kind==='held'){
  if(workflow.record.phase!=='stopped'||workflow.record.reason!=='interrupted'||!hold)return refuse('workflow_state');
  // The held checkpoint identity is validated against the snapshot's own continuation.
  if(!matchesNote)return refuse('continuation_changed');
 }
 else if(kind==='reconcile'||kind==='report'){
  if(kind==='reconcile'&&hold)return refuse('workflow_state');
  if(kind==='reconcile'&&noted&&!matchesNote)return refuse('continuation_changed');
 }
 else{
  const owner=admission.owner;
  if(!owner||typeof owner.instanceId!=='string'||!owner.instanceId||!Number.isInteger(owner.series))return refuse('owner_required');
  if(workflow.record.instanceId!==owner.instanceId||(workflow.record.series??0)!==owner.series)return refuse('not_owner');
  const phase=workflow.record.phase;
  if(!(phase==='starting'||phase==='running'||phase==='waiting'&&workflow.record.reason==='busy'))return refuse('workflow_state');
  if(hold)return refuse('workflow_state');
  const due=at(recovery?.dueAt);
  if(Number.isFinite(due)&&due>now)return refuse('backoff');
 }
 if(kind==='advance_post'){if(!lease||lease.id!==admission.leaseId||!(lease.expiresAt>now))return refuse('lease_lost');}
 else if(kind!=='report'&&live)return refuse('lease_live');
 const pins={generation:authority.generation,pointer:{programmeRunId:pointer.programmeRunId,generation:pointer.generation},workflowRevision:workflow.revision,continuationRevision:continuation.revision,...(kind==='advance_post'?{leaseId:admission.leaseId}:{noLiveLease:true}),...(kind==='gate'||kind==='advance_pre'||kind==='advance_post'?{owner:{instanceId:admission.owner.instanceId,series:admission.owner.series}}:{})};
 return {ok:true,shape:sameGeneration?'same_generation_unfinished':'prior_generation_settled',pins,...(witness?{witness}:{}),status:status.record,continuation:stored,identity:{statusRun:P,statusHop:status.record.hopId,hopId:stored.hopId,at:stored.at,interruptions:stored.interruptions??null,continuationRevision:continuation.revision,pointerGeneration:pointer.generation,owner:admission.owner?{...admission.owner}:null}};
}
function assessInterruptedRecovery({now,epgStage,publishedRunId,programmeRunId,sourceRunId,record,lease,status,diagnostics,authority,priorGeneration}){
 const refused=(reason,cause=null)=>({permit:'refused',reason,cause:cause||reason,budget:null,proof:null});
 if(!record||typeof record!=='object'||Array.isArray(record))return refused('owner_investigation','record_malformed');
 if(record.stage!=='paused'||record.reason!=='interrupted')return refused('not_interrupted');
 if(!authority||typeof authority!=='object'||authority.unavailable)return refused('authority_unavailable');
 if(authority.transfer==='loading')return refused('authority_loading');
 if(authority.mode!=='r2'&&authority.mode!=='d1')return refused('authority_unavailable');
 if(authority.mode==='d1'&&(authority.ready!==true||authority.transfer!=='idle'&&authority.transfer!=='committed'))return refused('authority_unavailable');
 if(epgStage!=='complete')return refused('epg_not_complete');
 const runs=[publishedRunId,programmeRunId,sourceRunId,record.programmeRunId];
 if(runs.some(id=>typeof id!=='string'||!id)||new Set(runs).size!==1)return refused('generation_mismatch');
 if(authority.ready&&authority.programmeRunId!==publishedRunId)return refused('generation_mismatch');
 if(!Number.isInteger(record.remainingChunks))return refused('owner_investigation','budget_malformed');
 if(record.remainingChunks<1)return refused('no_budget');
 if(lease!=null){
  if(typeof lease!=='object'||Array.isArray(lease)||typeof lease.expiresAt!=='number'||!Number.isFinite(lease.expiresAt))return refused('owner_investigation','lease_malformed');
  if(lease.expiresAt>now)return refused('lease_live');
 }
 const future=value=>{const at=Date.parse(value||'');return Number.isFinite(at)&&at>now;};
 if(future(record.retryAt)||future(record.nextCatchUpAt))return refused('backoff');
 const proof=interruptedCheckpointProof(record,status,diagnostics,priorGeneration);
 if(!proof.ok)return refused('owner_investigation',proof.cause);
 if(future(status?.retryAt))return refused('backoff');
 return {permit:'eligible',reason:'eligible',cause:null,budget:record.remainingChunks,proof:proof.proof,...(proof.pins?{pins:proof.pins}:{})};
}
// ADR 0251 decision 1.7: the external facts the dedicated D1 batch does not protect (sync stage, the programme report's run, the source ledger's run,
// the published generation and the best-effort diagnostics ring) are re-read as late as possible, immediately before each pinned write, and never reused
// from an earlier read. They are only vetoes (a positively observed claim on the hop's checkpoint, a moved run, an unfinished sync, an unreadable or
// malformed ring); their absence is never positive proof. Returns null, or {cause, transient}. `transient` drift maps to the existing retry vocabulary.
async function recoveryLateVeto(env,record){
 const C=record?.programmeRunId;
 let sync,programme,diagnostics,generation,source;
 try{
  [sync,programme,diagnostics,generation]=await Promise.all([loadJSON(env,'sync.json'),loadJSON(env,'programme.json'),loadJSON(env,CONTINUATION_DIAGNOSTICS_KEY),loadJSON(env,EPG_GENERATION_KEY)]);
  source=await loadJSON(env,'epg/discovery-latest.json',{archiveCounts:false,item:()=>null});
 }catch{return {cause:'authority_unavailable',transient:true};}
 if(sync?.stage!=='complete')return {cause:'epg_not_complete',transient:true};
 const published=generation?.phase==='published'?generation.programmeRunId||null:null;
 if(typeof C!=='string'||!C||published!==C||programme?.runId!==C||source?.programmeRunId!==C)return {cause:'generation_mismatch',transient:false};
 const recent=diagnostics&&typeof diagnostics==='object'&&!Array.isArray(diagnostics)&&Array.isArray(diagnostics.recent)?diagnostics.recent:null;
 if(diagnostics!=null&&recent==null)return {cause:'diagnostics_malformed',transient:false};
 if((recent||[]).some(item=>item?.checkpoint?.hopId===record.hopId&&(item?.interruption?.committed===true||item?.phase==='checkpointed'&&item?.checkpoint?.owned===true)))return {cause:'checkpoint_claimed',transient:false};
 return null;
}
// The recovery verdict reads the live generation's ledger itself, with the unpinned `env`, and never reuses the pinned
// read a status caller made: the two can differ (a generation published between them, or a D1-published generation
// beside an R2 ledger), and that difference is the `generation_mismatch` refusal. AIR-344 only changed how: the ledger is
// streamed and its items are dropped as they are read, so just its wrapper (the run id) is kept.
// ADR 0261: the legacy proof refused a foreign status of the record's OWN generation that is not finished; the dedicated evidence decides it.
function snapshotCandidate(verdict,current,status){return (verdict?.cause==='status_other_hop'||verdict?.cause==='status_malformed')&&sameGenerationCandidate(current,status);}
async function interruptedRecoveryFacts(env,{now,current,lease,published,programmeRunId,admission}){
 let authority;
 if(typeof DiscoveryAuthority==='undefined')authority={mode:'r2',ready:false,held:false,cutover:null,transfer:'idle'};
 else{try{authority=await DiscoveryAuthority.readAuthority(env);}catch{authority={unavailable:true};}}
 const blocked=!!authority?.unavailable||authority?.transfer==='loading';
 let status=null,sync=null,source=null,diagnostics=null;
 if(!blocked){
  try{
   [status,sync,diagnostics]=await Promise.all([loadJSON(env,'epg/discovery-status.json'),loadJSON(env,'sync.json'),loadJSON(env,CONTINUATION_DIAGNOSTICS_KEY)]);
   source=await loadJSON(env,'epg/discovery-latest.json',{archiveCounts:false,item:()=>null});
  }
  catch{authority={unavailable:true};}
 }
 else{try{sync=await loadJSON(env,'sync.json');}catch{sync=null;}}
 const input={now,epgStage:sync?.stage??null,publishedRunId:published,programmeRunId,sourceRunId:source?.programmeRunId??null,record:current,lease,status,diagnostics,authority};
 let verdict=assessInterruptedRecovery(input);
 // Report-only (ADR 0251 decision 3): a live or malformed lease is a runtime admission blocker, not evidence. The read-only report separates the two: it
 // re-evaluates the legacy proof without the lease row so the dedicated evidence is reached, and keeps the original verdict for every other input.
 if(admission?.kind==='report'&&verdict.permit==='refused'&&(verdict.cause==='lease_live'||verdict.cause==='lease_malformed')){
  const unleased=assessInterruptedRecovery({...input,lease:null});
  if(unleased.permit==='refused'&&(unleased.cause==='status_generation'||snapshotCandidate(unleased,current,status)))verdict=unleased;
 }
 // ADR 0251: only after the legacy proof refused with `status_generation`, and only where the caller names an admission point, the dedicated
 // coherent snapshot is read and the dedicated evidence evaluated. R2-only authority and every other caller keep the refusal.
 if(!(verdict.permit==='refused'&&(verdict.cause==='status_generation'||snapshotCandidate(verdict,current,status))&&admission&&authority?.mode==='d1'&&typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.readRecoveryProofSnapshot==='function'))return verdict;
 let snapshot;
 // ADR 0261 decision 3a: an unavailable snapshot is a retry wait, never a hold, and carries no witness.
 try{snapshot=await DiscoveryAuthority.readRecoveryProofSnapshot(env);}catch{return {permit:'refused',reason:'authority_unavailable',cause:'authority_unavailable',budget:null,proof:null,viaSnapshot:true,unproved:true};}
 const evidence=priorGenerationEvidence(snapshot,current,{...admission,now});
 // A changed or contended admission fact (a live or lost lease, a moved continuation, a workflow not in an admissible state, a not-yet-due backoff) is a
 // retryable refusal in the existing vocabulary, never a permanent evidence hold (ADR 0251 decision 4). Evidence causes stay `owner_investigation`.
 if(!evidence.ok){
  const transient=PRIOR_GENERATION_TRANSIENT.get(evidence.cause);
  // The legacy pre-read saw a foreign status of a settled generation; a coherent snapshot that now names the current generation (or a moved pointer)
  // is drift between two reads, not a stable evidence rejection: it is flagged so a writer never persists it as a hold.
  const drift=evidence.cause==='status_generation'||evidence.cause==='generation_mismatch',unproved=evidence.cause==='snapshot_unreadable'||evidence.cause==='authority_unavailable';
  return {permit:'refused',reason:transient||'owner_investigation',cause:evidence.cause,budget:null,proof:null,viaSnapshot:true,...(evidence.witness?{witness:evidence.witness}:{}),...(drift?{drift:true}:{}),...(unproved?{unproved:true}:{})};
 }
 // The post-lease admission holds the lease itself, so the lease row is judged from the snapshot (exactly the acquired lease), not by the pre-lease check.
 const verdictOn=assessInterruptedRecovery({...input,record:evidence.continuation,status:evidence.status,lease:admission.kind==='advance_post'||admission.kind==='report'?null:lease,priorGeneration:evidence});
 if(verdictOn.permit==='eligible'&&admission.kind==='report')return {permit:'refused',reason:'report_only',cause:'would_be_eligible',budget:verdictOn.budget,proof:verdictOn.proof};
 return verdictOn.permit==='eligible'?{...verdictOn,identity:evidence.identity}:{...verdictOn,viaSnapshot:true,...(verdictOn.cause==='checkpoint_claimed'&&evidence.witness?{witness:evidence.witness}:{})};
}
// `body.trace`, when a caller passes an object, is filled with the branch taken and every intermediate
// outcome (AIR-151). The same object is returned as `diagnostic`. It changes no decision.
async function advanceDiscovery(env,body={}){
 // AIR-687: for the Workflow executor (`caller: internal`) a busy that has no deadline of its own (a lost lease race, a record moved by another hop) waits for the fact that blocks it: the live lease's expiry, else one short recheck. It no longer defaults
 // to the hour boundary, where the hourly writers collide again. Other callers keep the hourly contract of `busyOutcome`.
 const busyUntil=async()=>{
  if(body.caller!=='internal')return undefined;
  let at=null;
  try{const held=await readDiscoveryLeaseValue(env);if(Number(held?.expiresAt)>Date.now())at=Number(held.expiresAt);}catch{}
  return new Date(at??Date.now()+DISCOVERY_FENCE_COLLISION_DEFER_MS).toISOString();
 };
 const now=Date.now(),trace=body.trace&&typeof body.trace==='object'?body.trace:{};
 trace.branch=null;trace.entry=null;trace.lease=null;trace.health=null;trace.recovery=null;trace.decision=null;trace.hopId=null;trace.budget=null;trace.chunk=null;trace.saved=null;
 let stored=await readContinuation(env),current=stored.record;
 trace.entry=continuationSummary(current);
 let lease=null,leaseHandled=false;
 if(typeof DiscoveryAuthority!=='undefined'){const routed=await DiscoveryAuthority.readLease(env);leaseHandled=routed.handled;if(routed.handled)lease=routed.lease;}
 if(!leaseHandled){const leaseObject=await env.BUCKET.get(DISCOVERY_LEASE_KEY);lease=leaseObject?await leaseObject.json():null;}
 trace.lease=lease?.expiresAt>now?'live':lease?'expired':'none';
 const running=current?.stage==='running';
 const [last,generation,report]=await Promise.all([running?loadJSON(env,'epg/discovery-status.json'):null,loadJSON(env,EPG_GENERATION_KEY),loadJSON(env,'programme.json')]);
 const published=generation?.phase==='published'?generation.programmeRunId||null:null;
 let health=continuationHealth(current,lease,last,now,published);
 trace.health=healthSummary(health);
 let recoveryBudget=null,recoveryVerdict=null;
 if(body.recoverInterrupted){
  const admission=body.chunks===0?{kind:'report'}:body.recoveryOwner?{kind:'advance_pre',owner:body.recoveryOwner}:undefined;
  const verdict=await interruptedRecoveryFacts(env,{now,current,lease,published,programmeRunId:report?.runId??null,admission});
  recoveryVerdict=verdict;
  trace.interruptedRecovery=verdict;
  const stopped=discoveryContract(current,{nextAction:'stop',reason:current?.reason??'interrupted'});
  if(body.chunks===0){trace.branch='recovery_report';return {stage:current?.stage||'idle',checked:0,remaining:null,discovery:stopped,recovery:verdict,diagnostic:trace};}
  if(verdict.permit!=='eligible'){trace.branch='recovery_refused';return {stage:current?.stage||'idle',checked:0,remaining:null,discovery:stopped,recovery:verdict,diagnostic:trace};}
  recoveryBudget=verdict.budget;
 }
 if(body.chunks===0){trace.branch='report_only';return {stage:current?.stage||'idle',checked:0,remaining:null,discovery:discoveryContract(current,runningOverride(health)),diagnostic:trace};}
 // AIR-751: the wait is the live lease's own expiry. `health.leaseExpiresAt` is null unless the record is `running`, so a hop killed after it took the lease but before it opened the record
 // (a platform retry then meets a settled record under a live lease) used to carry no deadline and fell back to the hourly gate. The lease row is the fact that blocks this call.
 if(lease?.expiresAt>now){trace.branch='lease_live';return busyOutcome(current,trace,health.leaseExpiresAt||(Number.isFinite(Number(lease.expiresAt))?new Date(Number(lease.expiresAt)).toISOString():null));}
 // Generation handoff: a checkpoint that does not belong to the published generation is superseded by a new
 // series for that generation (the checkpoint the commit would have queued), atomically against the record
 // read above. The superseded record's hop is never resumed and its decisions and statuses stay as written.
 const handoff=generationHandoff(current,health,published,report);
 if(handoff==='pending'){
  trace.branch='generation_pending';
  trace.recovery={orphanHopId:health.hopId,action:'generation_pending',chunkCompleted:health.chunkCompleted,budget:0,settled:false,superseded:diagnosticId(current.programmeRunId)};
  return {stage:current.stage,checked:0,remaining:null,discovery:discoveryContract(current,{state:current.stage==='running'?'running':current.stage,nextAction:'wait',nextCatchUpAt:nextCatchUpAt()}),diagnostic:trace};
 }
 if(handoff==='recover'){
  trace.branch='generation_handoff';
  const record={stage:'paused',reason:'epg_committed',at:new Date().toISOString(),hopId:null,remainingChunks:DISCOVERY_CHUNK_BUDGET,nextCatchUpAt:null,retryAt:null,programmeRunId:published};
  const replaced=await replaceContinuation(env,record,stored.etag);
  trace.recovery={orphanHopId:health.hopId,action:'generation_recovered',chunkCompleted:health.chunkCompleted,budget:DISCOVERY_CHUNK_BUDGET,settled:replaced,superseded:diagnosticId(current.programmeRunId)};
  if(!replaced){trace.branch='record_changed';const after=(await readContinuation(env)).record;trace.saved={...continuationSummary(after),owned:false,write:'other_hop'};return busyOutcome(after,trace,await busyUntil());}
  trace.saved={...continuationSummary(record),owned:true,write:'saved'};
  stored=await readContinuation(env);current=stored.record;health=continuationHealth(current,lease,null,now,published);
 }
 if(health.status==='orphaned'){
  // AIR-154: settle the orphan atomically against the record we read; a concurrent writer wins and we wait.
  const at=new Date().toISOString(),budget=Math.min(DISCOVERY_CHUNK_BUDGET,Math.max(1,Number.isInteger(current.remainingChunks)?current.remainingChunks:1));
  if(health.chunkCompleted){
   const record=continuationAfterChunk(last.programmeChanged?{...last,stage:'programme_changed'}:last,budget,current.hopId,at,current.programmeRunId);
   const settled=await replaceContinuation(env,record,stored.etag);
   trace.recovery={orphanHopId:health.hopId,action:'settled',chunkCompleted:true,budget:health.resumeBudget,settled};
   if(!settled){trace.branch='record_changed';const after=(await readContinuation(env)).record;trace.saved={...continuationSummary(after),owned:false,write:'other_hop'};return busyOutcome(after,trace,await busyUntil());}
   trace.saved={...continuationSummary(record),owned:true,write:'saved'};
   stored=await readContinuation(env);current=stored.record;
  }
  else if(health.failClosed){
   // The orphan's hop ended before its checkpoint, and so did the hop it was itself resumed from: fail closed.
   // The record keeps the budget, the generation and the count. `interrupted` is a stop for every ordinary step
   // until the next EPG commit opens a new series, the owner forces a resolve, or the separate interrupted-recovery
   // confirm passes. Nothing is run and no lease is taken.
   const interruptions=health.interruptions+1,record={stage:'paused',reason:'interrupted',at,hopId:current.hopId,remainingChunks:budget,nextCatchUpAt:null,retryAt:null,programmeRunId:current.programmeRunId??null,interruptions};
   const settled=await replaceContinuation(env,record,stored.etag);
   trace.recovery={orphanHopId:health.hopId,action:'interrupted',chunkCompleted:false,budget:0,settled,interruptions};
   if(!settled){trace.branch='record_changed';const after=(await readContinuation(env)).record;trace.saved={...continuationSummary(after),owned:false,write:'other_hop'};return busyOutcome(after,trace,await busyUntil());}
   trace.branch='interrupted';trace.saved={...continuationSummary(record),owned:true,write:'saved'};
   return {stage:'paused',checked:0,remaining:null,discovery:discoveryContract(record),diagnostic:trace};
  }
  else trace.recovery={orphanHopId:health.hopId,action:'resumed',chunkCompleted:false,budget:health.resumeBudget,settled:false,interruptions:health.interruptions+1};
 }
 const decision=recoveryBudget!=null?{run:true,budget:recoveryBudget}:continuationDecision(current,now);
 const hardWait=current&&(['chunk_budget','backoff'].includes(current.reason)||current.stage==='error'||current.retryAt)&&Date.parse(current.retryAt||current.nextCatchUpAt||0)>now;
 trace.decision={run:decision.run,budget:decision.run?decision.budget:null,force:!!body.force,hardWait:!!hardWait,nextAction:decision.run?null:decision.contract?.nextAction??null,...(recoveryBudget!=null?{recovery:true}:{})};
 if(!decision.run&&(!body.force||hardWait)){trace.branch=trace.recovery?.settled&&trace.recovery.action==='settled'?'orphan_settled':'contract';return {stage:decision.contract.state,checked:0,remaining:null,discovery:decision.contract,diagnostic:trace};}
 if(recoveryBudget!=null&&!env.TMDB_API_READ_ACCESS_TOKEN){
  trace.branch='recovery_refused';
  const verdict={permit:'refused',reason:'missing_secret',cause:'missing_secret',budget:null,proof:null};
  trace.interruptedRecovery=verdict;
  return {stage:current?.stage||'idle',checked:0,remaining:null,discovery:discoveryContract(current,{nextAction:'stop'}),recovery:verdict,diagnostic:trace};
 }
 if(recoveryBudget!=null&&body.onPersist)await body.onPersist();
 if(!env.TMDB_API_READ_ACCESS_TOKEN){
  trace.branch='missing_secret';
  const record={stage:'error',reason:'missing_secret',at:new Date().toISOString(),hopId:null,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:current?.programmeRunId??null};
  await saveJSON(env,CONTINUATION_KEY,record);trace.saved={...continuationSummary(record),owned:true};return {stage:'missing_secret',checked:0,remaining:null,discovery:discoveryContract(record,{nextAction:'stop'}),diagnostic:trace};
 }
 const takenLease=await takeDiscoveryLease(env),acquired=takenLease.lease;
 if(!acquired){
  // ADR 0135: the EPG-priority pause is a busy with its own poll time. It is not a failure, a lost lease or a stall, and the poll does not lift it.
  if(takenLease.busy?.kind==='epg_priority'){trace.branch='epg_priority';trace.epgPriority={owedDayKey:takenLease.busy.owedDayKey??null,ownerKind:takenLease.busy.ownerKind??'none',holdExpiresAt:takenLease.busy.holdExpiresAt??null};return busyOutcome(current,trace,takenLease.busy.nextCatchUpAt??null);}
  trace.branch='lease_lost';return busyOutcome(current,trace,await busyUntil());
 }
 // AIR-154 fence: the decision was made on the record read before the lease; another hop may have moved
 // it meanwhile. A changed record is not ours to continue from, so the lease is released and we wait.
 const fresh=await readContinuation(env);
 if(fresh.etag!==stored.etag){await releaseDiscoveryLease(env,acquired);trace.branch='record_changed';trace.saved={...continuationSummary(fresh.record),owned:false,write:'other_hop'};return busyOutcome(fresh.record,trace,await busyUntil());}
 // ADR 0251 decision 4: for the prior-generation proof the evidence is read again in ONE snapshot after the lease is held, must name the same
 // intended identities, and the opening write below carries its pins (exact lease, pointer run and generation, owner, generation). A difference is a
 // retryable conflict: the lease is released, no attempt is spent and no hold is installed.
 let openPins=null;
 if(recoveryBudget!=null&&recoveryVerdict?.pins){
  // The conflict is a diagnostic reason, never a refusal verdict: `trace.interruptedRecovery` keeps the evaluated verdict, so the Workflow takes its busy loop and installs no hold.
  const conflict=async cause=>{await releaseDiscoveryLease(env,acquired);trace.branch='record_changed';trace.recoveryConflict={cause};trace.saved={...continuationSummary(fresh.record),owned:false,write:'other_hop'};return busyOutcome(fresh.record,trace,await busyUntil());};
  let again;
  try{
   // Everything the verdict uses is read afresh after the lease: the published generation and the programme run included, not the values read before acquisition.
   const [generationNow,reportNow]=await Promise.all([loadJSON(env,EPG_GENERATION_KEY),loadJSON(env,'programme.json')]);
   again=await interruptedRecoveryFacts(env,{now:Date.now(),current:fresh.record,lease:null,published:generationNow?.phase==='published'?generationNow.programmeRunId||null:null,programmeRunId:reportNow?.runId??null,admission:{kind:'advance_post',owner:body.recoveryOwner,leaseId:acquired.id}});
  }
  catch{again={permit:'refused',reason:'authority_unavailable',cause:'authority_unavailable'};}
  const same=again.permit==='eligible'&&again.proof===recoveryVerdict.proof&&JSON.stringify(again.identity)===JSON.stringify(recoveryVerdict.identity);
  if(!same)return conflict(again.permit==='eligible'?'identity_changed':again.cause||again.reason);
  const veto=await recoveryLateVeto(env,fresh.record);
  if(veto)return conflict(veto.cause);
  openPins=again.pins;
 }
 const hopId=acquired.id,budget=decision.run?decision.budget:DISCOVERY_CHUNK_BUDGET;
 trace.branch='chunk';trace.hopId=hopId;trace.budget=budget;
 // The running record names the generation the chunk will pin to, so a later orphan check can match it.
 const programmeRunId=current?.programmeRunId??published??null;
 // A hop resumed from an orphan that never reached its checkpoint carries the interruption count forward.
 // An interrupted-recovery hop starts one below the fail-closed limit, so a death before its checkpoint
 // stops the series again instead of becoming an automatic resume.
 const interruptions=recoveryBudget!=null?DISCOVERY_INTERRUPTION_LIMIT-1:trace.recovery?.action==='resumed'?trace.recovery.interruptions:0;
 const recoveryPermit=recoveryBudget!=null?{kind:'interrupted',at:new Date().toISOString(),fromHopId:diagnosticId(current?.hopId)}:null;
 let opened;
 try{opened=await replaceContinuation(env,{stage:'running',reason:null,at:new Date().toISOString(),hopId,remainingChunks:budget,nextCatchUpAt:null,retryAt:null,programmeRunId,...(interruptions?{interruptions}:{}),...(recoveryPermit?{recoveryPermit}:{})},fresh.etag,openPins?{recoveryPins:openPins}:undefined);}
 catch(error){
  // ADR 0251: the pinned opening owns the lease it just took. A typed EPG-priority refusal is the existing busy wait with that deadline, and any other error
  // releases the lease before it propagates; none of them charges an attempt or installs a hold. Legacy proofs keep their current propagation.
  if(!openPins)throw error;
  try{await releaseDiscoveryLease(env,acquired);}catch{}
  if(error?.code==='discovery_epg_priority'){trace.branch='epg_priority';return busyOutcome(current,trace,error.priority?.nextCatchUpAt??await busyUntil());}
  throw error;
 }
 if(!opened){await releaseDiscoveryLease(env,acquired);trace.branch='record_changed';const after=(await readContinuation(env)).record;trace.saved={...continuationSummary(after),owned:false,write:'other_hop'};return busyOutcome(after,trace,await busyUntil());}
 // The hop's checkpoint is the first durable write after its hop-marked status: the chunk calls `checkpoint`
 // right after saving that status, before the score preview, the lease release and the
 // diagnostics ring. An invocation that ends during those trailing writes, or whose response is lost on the way
 // to the client, therefore leaves a settled record rather than an orphan; the orphan settle remains the repair
 // for an end between the status write and the checkpoint write. A failure after the checkpoint is a trailing
 // failure: the step stays committed and the error is classified in `trailingError`. The lease is released after
 // the checkpoint; a failed release cannot undo it and only makes the next hop wait until the lease expires.
 let result,committed=null,chunkMeter=null;trace.leaseReleased=null;trace.trailingError=null;
 const checkpoint=async summary=>{const record=continuationAfterChunk(summary,budget,hopId,new Date().toISOString(),programmeRunId);committed={summary,record,outcome:await saveOwnedContinuation(env,hopId,record)};if(body.onCheckpoint)await body.onCheckpoint(committed);};
 const release=async()=>{try{await releaseDiscoveryLease(env,acquired);trace.leaseReleased=true;}catch{trace.leaseReleased=false;}};
 try{
  result=report?.films?await resolveDiscoveryChunk(env,report,body.limit||24,acquired,checkpoint,now,Number.isFinite(body.chunkBudgetMs)&&body.chunkBudgetMs>0?body.chunkBudgetMs:PAGED_CHUNK_BUDGET_MS):{stage:'awaiting_epg_discovery',checked:0,remaining:null};
 }catch(e){
  if(committed){result=committed.summary;trace.trailingError=diagnosticErrorCode(e);}
  else{
   chunkMeter=meterSnapshot(env);   // the invocation totals AT the original failure, before assessment, checkpoint and release spend more
   // AIR-952: the original failure is logged ONCE here, before the fallible assessment, checkpoint and release, whether or not the checkpoint then succeeds (a recovered failure returns a typed result and no exception reaches the Workflow step).
   // A checkpoint that fails afterwards is a separate, secondary line written by the Workflow step that sees that exception.
   try{if(typeof logWorkflowFailure==='function')logWorkflowFailure('chunk',e,chunkMeter,null);}catch{}
   const failure=discoveryFailureFields(e,e?.timings);
   const typed=TYPED_DISCOVERY_CODES.has(failure.error);
   // AIR-687: any `discovery_fence` thrown outside `guarded` (a status, checkpoint or assignment write, a read-side generation compare, a direct refusal) is re-evaluated: `assessFenceRefusal` decides only whether the series
   // needs another chunk. While it can (everything but a positively superseded run) the series waits a short, backed-off interval instead of the hour boundary where the hourly writers collide again. A superseded run keeps the
   // fail-closed `error` record below, with the fact recorded as `fenceBasis`.
   // AIR-722: a typed `discovery_unavailable` (a transient read, or a write whose acknowledgement was lost) uses the same read-only assessment and the same capped backoff as a fence. It is not relabelled as a fence. A run the assessment shows is superseded keeps the fail-closed error. The refused hop writes nothing more; the next chunk reconciles by reading the committed rows back (decisions and slots stay idempotent per key).
   let revalidation=null,fenceBasis=null,availabilityBasis=null;
   if(typed&&programmeRunId&&(failure.error==='discovery_fence'||failure.error==='discovery_unavailable')){
    let assessment;
    try{assessment=await assessFenceRefusal(env,e,programmeRunId,acquired);}catch{assessment={revalidate:true,cause:'read_or_direct',basis:'state_unreadable'};}
    if(assessment.revalidate){
     const collisions=failure.error==='discovery_fence'?'fenceCollisions':'availabilityCollisions';
     const count=(Number(current?.[collisions])||0)+1;
     revalidation={kind:failure.error==='discovery_fence'?'fence':'availability',count,delayMs:fenceRevalidationDelayMs(count),assessment,failedAt:failure.failedAt,work:e?.chunkSummary&&typeof e.chunkSummary==='object'?e.chunkSummary:null};
    }else if(failure.error==='discovery_fence')fenceBasis=assessment.basis;
    else availabilityBasis=assessment.basis;
   }
   const retryAt=revalidation?new Date(Date.now()+revalidation.delayMs).toISOString():null;
   result=revalidation?.kind==='fence'?{...fenceWork(revalidation.work),stage:'partial',fenceRevalidation:true,generationCollision:revalidation.assessment.cause==='generation_moved',fenceCollisions:revalidation.count,fenceCause:revalidation.assessment.cause,fenceBasis:revalidation.assessment.basis,failedAt:revalidation.failedAt??null,failureKind:'fence',error:null,retryAt,programmeRunId}
    :revalidation?{...fenceWork(revalidation.work),stage:'partial',availabilityRevalidation:true,availabilityCollisions:revalidation.count,availabilityCause:revalidation.assessment.cause,availabilityBasis:revalidation.assessment.basis,failedAt:revalidation.failedAt??null,failureKind:'other',error:null,retryAt,programmeRunId}
    :{stage:'error',...(fenceBasis?{fenceBasis}:{}),...(availabilityBasis?{availabilityBasis}:{}),error:typed?failure.error:String(e?.message||e).slice(0,120),failedAt:typed?failure.failedAt:null,failureKind:typed?failure.failureKind:null,failureConstraint:typed?failure.failureConstraint:null,checked:0,remaining:null,...(e?.name==='LeaseLostError'?{timings:e.timings||null}:{})};
  }
 }
 trace.chunk=chunkSummary(result);
 if(!committed){try{await checkpoint(result);}catch(e){await release();throw e;}}
 await release();
 const {record,outcome}=committed,kept=outcome.saved?record:outcome.record;
 trace.saved={...continuationSummary(kept),owned:outcome.saved,write:outcome.saved?'saved':outcome.reason};
 // An unsaved checkpoint of a record that still names this hop is an orphan the next call settles from the
 // hop-marked status; the contract says so instead of claiming the checkpoint was stored.
 const contract=outcome.saved?discoveryContract(record):kept?.stage==='running'&&kept.hopId===hopId?discoveryContract(kept,{state:'running',reason:'orphaned',nextAction:'continue',remainingChunks:Math.max(0,budget-1),nextCatchUpAt:null}):discoveryContract(kept);
 return {...result,discovery:contract,...(trace.interruptedRecovery?{recovery:trace.interruptedRecovery}:{}),diagnostic:trace};
}
// Workflow mode never rewrites the continuation record into `delegated`. The stored contract stays what the
// Workflow reads; only the HTTP body tells an external client to stop driving chunks.
function delegatedContract(contract,workflow){
 const overlaid=discoveryContract(null,{state:contract?.state,remainingChunks:contract?.remainingChunks,nextAction:'wait',reason:'delegated',at:contract?.at,nextCatchUpAt:contract?.nextCatchUpAt,retryAt:contract?.retryAt,programmeRunId:contract?.programmeRunId});
 return {...overlaid,delegated:true,executor:'workflow',workflow:workflow||null};
}
async function noteDiscoveryWorkflow(env){
 if(typeof ensureDiscoveryWorkflow!=='function')return {started:false,reason:'workflow_unavailable'};
 try{return await ensureDiscoveryWorkflow(env);}catch{return {started:false,reason:'start_uncertain',uncertain:true};}
}
async function presentQueuedDiscovery(env,discovery){
 if(discovery?.nextAction==='stop')return {discovery,executor:'workflow',delegated:false};
 const workflow=await noteDiscoveryWorkflow(env);
 return {discovery:delegatedContract(discovery,workflow),executor:'workflow',delegated:true,workflow};
}
async function presentContinuationDiscovery(env){
 const now=Date.now(),stored=await readContinuation(env),current=stored.record;
 const lease=await loadJSON(env,'epg/resolver-lease.json');
 const generation=await loadJSON(env,EPG_GENERATION_KEY);
 const published=generation?.phase==='published'?generation.programmeRunId||null:null;
 const last=current?.stage==='running'?await loadJSON(env,'epg/discovery-status.json'):null;
 const health=continuationHealth(current,lease,last,now,published);
 const contract=discoveryContract(current,current?.stage==='running'?runningOverride(health):{});
 if(contract.nextAction==='stop')return {discovery:{...contract,delegated:false,executor:'workflow'},executor:'workflow',delegated:false,workflow:null};
 const workflow=await noteDiscoveryWorkflow(env);
 return {discovery:delegatedContract(contract,workflow),executor:'workflow',delegated:true,workflow};
}
// AIR-598. ONE model of the Discovery queue for every reader: the footer row «Распознавание», the hourly Monitor, the hourly Events report, the operational
// status (HTTP and MCP) and the admin data health. Each of them used to judge the same records with its own rule (a `chunk_budget` gate was a backlog to the
// Monitor and the operational readout, a stale gate plus a ledger count was "no confirmed progress" to the footer, and only the Events report could prove a drained
// queue), so the same facts read as "empty" in one place and as an incident in another. Now there is one bounded reader (`readDiscoveryEvidence`) and one pure
// classification (`discoveryQueueState`); every consumer maps the classification to its own presentation or confirmation policy and never re-derives the facts.
// Pure (AIR-595). The executor stopped for good on an empty backlog and the continuation of the same generation has no chunk left to run.
function discoveryDrainedSeries(record,continuation,programmeRunId){
 return typeof programmeRunId==='string'&&!!programmeRunId&&record?.phase==='stopped'&&record.reason==='backlog_empty'&&record.programmeRunId===programmeRunId
  &&continuation?.programmeRunId===programmeRunId&&continuation.stage==='paused'&&continuation.reason==='chunk_budget'&&continuation.remainingChunks===0&&typeof continuation.hopId==='string'&&!!continuation.hopId;
}
// Pure. The status file is the reading of the continuation's own last chunk (same generation, same non-empty `hopId`), with no error and every part of the queue
// (remaining, cheap-pass, deferred, waiting-retry) the number 0. A missing, null, negative, fractional or non-numeric part is unknown and never a zero.
function discoveryZeroStatus(status,continuation,programmeRunId){
 if(!status||typeof status!=='object'||status.programmeRunId!==programmeRunId||typeof continuation?.hopId!=='string'||!continuation.hopId||status.hopId!==continuation.hopId||status.error)return false;
 return ['remaining','cheapRemaining','deferred','waitingRetry'].every(name=>status[name]===0);
}
// A live lease is a Discovery writer at work unless the lease names the EPG publication as its holder (ADR 0135: `holderKind` `epg`). A lease without a known holder
// is a Discovery writer: it is never ignored.
function discoveryLeaseLive(lease,now){return !!lease&&typeof lease==='object'&&Number(lease.expiresAt)>now;}
function discoveryWriterLive(lease,now){return discoveryLeaseLive(lease,now)&&lease.holderKind!=='epg';}
function discoveryQuarantined(workflow){return !!workflow&&(workflow.recovery?.quarantined===true||workflow.reason==='recovery_exhausted');}
// Pure. The ONE proof that the queue of `programmeRunId` is empty, used by the classification and by the hourly Events report alike. Both proofs need the status
// written by the continuation's own last chunk with all four parts a numeric zero and no error (`discoveryZeroStatus`), and nothing that contradicts them: no
// quarantined executor record of that generation and no live Discovery writer (`lease` is the lease as read; the EPG publication's lease does not count).
// - `complete`: the continuation of that generation says complete;
// - `drained` (AIR-595): the executor record stopped on `backlog_empty` and the continuation paused on `chunk_budget` with no chunk left. The legacy alias sweep
//   (ADR 0158) that kept the series from saying complete re-checks films already decided; it is not part of the queue.
// No timestamp takes part: a proof of the same generation does not expire, and a stale gate never turns it into a backlog.
function discoveryQueueProof({programmeRunId,continuation,workflow,status,lease=null,now=Date.now()}={}){
 const none={empty:false,proof:null};
 if(typeof programmeRunId!=='string'||!programmeRunId||!continuation||continuation.programmeRunId!==programmeRunId)return none;
 const sameWorkflow=workflow?.programmeRunId===programmeRunId?workflow:null;
 if(discoveryQuarantined(sameWorkflow)||discoveryWriterLive(lease,now)||!discoveryZeroStatus(status,continuation,programmeRunId))return none;
 if(continuation.stage==='complete')return {empty:true,proof:'complete'};
 if(discoveryDrainedSeries(sameWorkflow,continuation,programmeRunId))return {empty:true,proof:'drained'};
 return none;
}
const DISCOVERY_QUEUE_STATES=['empty','running','backlog','paused','failed','blocked','unknown'];
const discoveryQueueCount=value=>Number.isInteger(value)&&value>=0?value:null;
const discoveryQueueTime=value=>{const ms=Date.parse(typeof value==='string'?value:'');return Number.isFinite(ms)?new Date(ms).toISOString():null;};
// The queue reading of one generation from its status file: numbers only when they are non-negative integers, the error as a flag. Another generation's status is no reading.
function discoveryQueueReading(status,programmeRunId){
 if(!status||typeof status!=='object'||!programmeRunId||status.programmeRunId!==programmeRunId)return null;
 return {remaining:discoveryQueueCount(status.remaining),cheapRemaining:discoveryQueueCount(status.cheapRemaining),deferred:discoveryQueueCount(status.deferred),
  waitingRetry:discoveryQueueCount(status.waitingRetry),error:status.error?true:null,hopId:typeof status.hopId==='string'&&status.hopId?status.hopId:null,finishedAt:discoveryQueueTime(status.finishedAt)};
}
// The admission gate as one observation: `none` (no gate was read: outside D1 authority, where nothing pauses Discovery), `inert` (the pause table is absent),
// `clear`, `paused`, `unreadable` (the gate answered unknown or unreadable, or could not be read: it fails closed) or `moved` (the gate read named another published
// generation than the snapshot: a publication between the two reads).
function discoveryAdmission(pause,published){
 if(!pause)return 'none';
 if(typeof pause.publishedProgrammeRunId==='string'&&pause.publishedProgrammeRunId&&pause.publishedProgrammeRunId!==published)return 'moved';
 if(pause.present===false)return 'inert';
 if(pause.paused===true)return 'paused';
 if(pause.paused===false&&pause.unreadable!==true&&pause.present===true)return 'clear';
 return 'unreadable';
}
// Pure. What the evidence of `readDiscoveryEvidence` (or the same fields from a caller's own consistent read) says about the queue of the published generation.
// `state`:
// - `empty`: proven by `discoveryQueueProof` (`reason` `complete` or `drained`); `owed` false.
// - `running`: a live Discovery writer holds the lease (a lease that could not be read is `unknown` / `lease_unread`, never a writer). `recordsProof` (`complete` or
//   `drained`, else absent): the records of this generation prove that no queue work is owed under that writer.
// - `backlog`: work is owed (a chunk budget, or a non-zero part of the reading of this generation) and admission is confirmed; `eligible` says whether the policy
//   allows progress now (a future gate or backoff waits; a `chunk_budget` with a known remaining count is renewed by the Workflow at once).
// - `paused`: the EPG-priority pause (ADR 0135) holds new admission and the queue is not proven empty (`awaiting_certificate` while the published run is not yet
//   certified complete, ADR 0175). Not a fault and not empty.
// - `failed`: the continuation recorded an error; it is retried by policy, work stays owed.
// - `blocked`: needs the owner (`quarantined`, `interrupted`, `missing_secret`).
// - `unknown`: anything that proves neither work nor its absence, or owed work whose admission cannot be confirmed: an unreadable or loading authority, no
//   publication or continuation, a continuation of another generation or a handoff, a missing or foreign status, partial counts, an all-zero reading whose proof is
//   incomplete (`drain_unconfirmed`), an unreadable admission gate (`admission_unreadable`) or a gate read of another generation (`gate_generation_moved`).
// The counts and times are the stored facts of the judged generation, never computed and never filled from another generation. `allowedAt` is when the policy
// allows the next step for owed work: the passed gate, the checkpoint when the Workflow renews a known budget at once, a future gate while it waits, or null.
// `observedAt` is the read time.
function discoveryQueueState(evidence,now=Date.now()){
 const e=evidence&&typeof evidence==='object'?evidence:{};
 const records=e.records&&typeof e.records==='object'?e.records:{};
 const unavailable=Array.isArray(e.unavailable)?e.unavailable:[];
 const published=typeof e.published==='string'&&e.published?e.published:null;
 const c=records.continuation&&typeof records.continuation==='object'?records.continuation:null;
 const same=!!(published&&c&&c.programmeRunId===published);
 const reading=same?discoveryQueueReading(records.status,published):null;
 const workflow=same&&records.workflow?.programmeRunId===published?records.workflow:null;
 const pauseIn=e.pause&&typeof e.pause==='object'?e.pause:null;
 const pause=pauseIn?{present:typeof pauseIn.present==='boolean'?pauseIn.present:null,paused:typeof pauseIn.paused==='boolean'?pauseIn.paused:null,reason:typeof pauseIn.reason==='string'?pauseIn.reason:null,detail:typeof pauseIn.detail==='string'?pauseIn.detail:null,unreadable:pauseIn.unreadable===true,nextCatchUpAt:discoveryQueueTime(pauseIn.nextCatchUpAt),publishedProgrammeRunId:typeof pauseIn.publishedProgrammeRunId==='string'?pauseIn.publishedProgrammeRunId:null}:null;
 const admission=discoveryAdmission(pause,published);
 const gateAt=same?discoveryQueueTime(c.retryAt)||discoveryQueueTime(c.nextCatchUpAt):null;
 const base={schemaVersion:1,state:'unknown',reason:null,owed:null,eligible:null,proof:null,provenAt:null,allowedAt:null,admission,diagnosis:null,programmeRunId:published,
  continuationProgrammeRunId:c&&typeof c.programmeRunId==='string'?c.programmeRunId:null,hopId:same&&typeof c.hopId==='string'&&c.hopId?c.hopId:null,
  stage:c&&typeof c.stage==='string'?c.stage:null,continuationReason:c&&typeof c.reason==='string'?c.reason:null,
  remainingChunks:same?discoveryQueueCount(c.remainingChunks):null,remaining:reading?.remaining??null,cheapRemaining:reading?.cheapRemaining??null,deferred:reading?.deferred??null,waitingRetry:reading?.waitingRetry??null,
  gateAt,checkpointAt:same?discoveryQueueTime(c.at):null,lastChunkAt:reading?.finishedAt??null,fenceCollisions:same?discoveryQueueCount(c.fenceCollisions):null,availabilityCollisions:same?discoveryQueueCount(c.availabilityCollisions):null,usefulProgressAt:workflow?discoveryQueueTime(workflow.lastUsefulProgressAt)||null:null,usefulProgressSince:workflow?discoveryQueueTime(workflow.usefulProgressTrackedSince)||null:null,observedAt:discoveryQueueTime(e.observedAt)||new Date(now).toISOString(),pause};
 const out=(state,reason,extra={})=>({...base,state,reason,...extra});
 if(e.authority?.state==='unavailable')return out('unknown','authority_unavailable');
 if(unavailable.some(name=>['authority','status','continuation','workflow','generation'].includes(name)))return out('unknown','records_unreadable');
 if(e.authority?.state==='loading')return out('unknown','authority_loading');
 if(!published)return out('unknown','no_publication');
 if(!c)return out('unknown','no_continuation');
 if(!same)return out('unknown','generation_mismatch');
 if(c.reason==='programme_changed')return out('unknown','generation_handoff');
 const leaseUnread=unavailable.includes('lease')||records.lease===undefined;
 const pauseReason=pause?.detail==='awaiting_complete'?'awaiting_certificate':'epg_priority';
 // Every path that needs a NEW Discovery writer (resuming an orphaned `running` record, retrying a recorded error, running owed work) is admitted only under a
 // confirmed admission: a held pause waits (`paused`), an unreadable gate or a gate read of another generation proves nothing (`unknown`). The underlying
 // diagnosis is kept in `diagnosis`; nothing claims allowed progress during a refusal.
 const refused=(owedValue,diagnosis)=>admission==='paused'?out('paused',pauseReason,{owed:owedValue,eligible:false,allowedAt:null,diagnosis})
  :admission==='unreadable'?out('unknown','admission_unreadable',{owed:owedValue,eligible:null,allowedAt:null,diagnosis})
  :admission==='moved'?out('unknown','gate_generation_moved',{owed:owedValue,eligible:null,allowedAt:null,diagnosis}):null;
 // A lease that could not be read is uncertainty, never a writer and never progress.
 if(c.stage==='running'){
  if(leaseUnread)return out('unknown','lease_unread',{owed:true,eligible:null,diagnosis:{state:'running',reason:'lease_unread'}});
  if(discoveryWriterLive(records.lease,now))return out('running','live_lease',{owed:true,eligible:false});
  // No Discovery writer holds the lease (none, expired, or the EPG publication's): the record is an orphan whose resumption needs admission.
  return refused(true,{state:'backlog',reason:'orphaned'})||out('backlog','orphaned',{owed:true,eligible:true,allowedAt:null});
 }
 const proof=discoveryQueueProof({programmeRunId:published,continuation:c,workflow,status:records.status,lease:leaseUnread?null:records.lease,now});
 if(proof.empty&&!leaseUnread)return out('empty',proof.proof,{owed:false,eligible:false,proof:proof.proof,provenAt:reading?.finishedAt??null});
 const parts=reading?[reading.remaining,reading.cheapRemaining,reading.deferred,reading.waitingRetry]:[];
 const owed=base.remainingChunks>0||parts.some(value=>value>0);
 const known=owed?true:null;
 // A live Discovery writer (a hop between its admission and its `running` checkpoint) is work in progress; a proof is never taken while one holds the lease.
 if(leaseUnread)return out('unknown','lease_unread',{owed:known,eligible:null});
 if(discoveryWriterLive(records.lease,now)){
  // A writer on a drained series (the idle Watchlist handoff settle takes this lease and writes no continuation): the stored records, judged without the lease, may
  // still prove that no queue work is owed. That is named in `recordsProof`; the state stays `running`, and `empty` is never claimed while a writer holds the lease.
  const settled=known?null:discoveryQueueProof({programmeRunId:published,continuation:c,workflow,status:records.status,lease:null,now}).proof;
  return out('running','live_lease',{owed:known,eligible:false,...(settled?{recordsProof:settled}:{})});
 }
 if(discoveryQuarantined(workflow))return out('blocked','quarantined',{owed:known,eligible:false});
 if(c.reason==='interrupted')return out('blocked','interrupted',{owed:known,eligible:false});
 if(c.reason==='missing_secret')return out('blocked','missing_secret',{owed:known,eligible:false});
 const gateMs=gateAt?Date.parse(gateAt):null,gated=gateMs!==null&&gateMs>now;
 if(c.stage==='error'){
  const failure=typeof c.reason==='string'&&c.reason?c.reason:'error';
  return refused(true,{state:'failed',reason:failure})||out('failed',failure,{owed:true,eligible:!gated,allowedAt:gateAt});
 }
 if(c.reason==='idle')return out('unknown','awaiting_epg_discovery');
 if(owed){
  const refusal=refused(true,null);
  if(refusal)return refusal;
  const renewed=c.reason==='chunk_budget'&&reading?.remaining>0;
  const reason=c.reason==='backoff'||c.retryAt?'backoff':c.reason==='chunk_budget'?'chunk_budget':'pending';
  const eligible=renewed||!gated;
  // `allowedAt`: a passed gate, the checkpoint when a known budget is renewed at once under a future gate, no time without a gate, the future gate while it waits.
  return out('backlog',reason,{owed:true,eligible,allowedAt:eligible?(gateAt?(gated?base.checkpointAt:gateAt):null):gateAt});
 }
 if(admission==='paused')return out('paused',pauseReason,{owed:null,eligible:false,allowedAt:null});
 if(!reading)return out('unknown',records.status&&records.status.programmeRunId!==published?'status_foreign':'no_status');
 if(parts.some(value=>value===null))return out('unknown','partial_counts');
 return out('unknown','drain_unconfirmed');
}
// The lease as stored, read the way a Discovery hop reads it: the D1 row at D1 authority (`DiscoveryAuthority.readLease`, which stays readable while a ledger seal
// is loading), otherwise the R2 object. Read only.
async function readDiscoveryLeaseValue(env){
 if(typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.readLease==='function'){const routed=await DiscoveryAuthority.readLease(env);if(routed.handled)return routed.lease??null;}
 const object=await env.BUCKET.get(DISCOVERY_LEASE_KEY);return object?await object.json():null;
}
// AIR-598. The bounded reader behind `discoveryQueueState`: the small Discovery records of one consistent snapshot (one D1 batch of single-row SELECTs under
// D1 authority: authority, transfer, status, continuation, Workflow record, lease with its holder kind, projector window; the same small R2 objects, each read on
// its own, outside it) and, under D1 authority, the EPG-priority pause as the writers would judge it now (`readDiscoveryGates`, read only), kept whole with the
// published generation that read saw, so a publication between the two reads is detected. Never the ledger, the decisions, the catalog or TMDB, never a write.
// A record that cannot be read is named in `unavailable`; it is never filled from another source. A gate that cannot be read is unreadable, never clear.
const DISCOVERY_EVIDENCE_NONE=()=>({status:null,continuation:null,workflow:null,lease:null,window:null});
const DISCOVERY_GATE_UNREADABLE=()=>({present:null,paused:null,reason:'unknown',nextCatchUpAt:null,unreadable:true});
async function readDiscoveryGatePause(env,now){
 if(typeof DiscoveryAuthority?.readDiscoveryGates!=='function')return DISCOVERY_GATE_UNREADABLE();
 try{const gates=await DiscoveryAuthority.readDiscoveryGates(env,now);return gates?.priority&&typeof gates.priority==='object'?{...gates.priority,publishedProgrammeRunId:gates.publishedProgrammeRunId??null}:DISCOVERY_GATE_UNREADABLE();}
 catch{return DISCOVERY_GATE_UNREADABLE();}
}
async function readDiscoveryEvidence(env,options={}){
 const now=Number.isFinite(options.now)?options.now:Date.now(),unavailable=[];
 let snapshot=null,records,authority,source;
 if(typeof DiscoveryAuthority!=='undefined'){
  try{snapshot=await DiscoveryAuthority.readOperationalSnapshot(env);}
  catch(error){unavailable.push('authority');authority={state:'unavailable',cause:diagnosticErrorCode(error)};}
 }
 if(snapshot?.handled){
  source='d1_snapshot';authority=snapshot.authority;records=snapshot.records||DISCOVERY_EVIDENCE_NONE();
  for(const name of snapshot.unreadable||[])unavailable.push(name);
 }else if(authority?.state==='unavailable'){
  source='none';records=DISCOVERY_EVIDENCE_NONE();
 }else{
  // Outside D1 authority the same records are small R2 objects, each read on its own; one that fails is named, not guessed.
  source='r2_objects';authority={state:'r2',mode:'r2',cutover:null,transfer:null,generation:null,programmeRunId:null,publishedProgrammeRunId:null};
  const read=async(name,key)=>{try{return await loadJSON(env,key);}catch{unavailable.push(name);return null;}};
  const [status,continuation,workflow,lease,generation]=await Promise.all([read('status','epg/discovery-status.json'),read('continuation',CONTINUATION_KEY),read('workflow','epg/discovery-workflow.json'),read('lease',DISCOVERY_LEASE_KEY),read('generation',EPG_GENERATION_KEY)]);
  records={status,continuation,workflow,lease,window:null};
  authority.publishedProgrammeRunId=generation?.phase==='published'?generation.programmeRunId||null:null;
 }
 const pause=source==='d1_snapshot'?await readDiscoveryGatePause(env,now):null;
 return {observedAt:new Date(now).toISOString(),source,authority,published:authority.publishedProgrammeRunId||null,records,unavailable:[...new Set(unavailable)],pause};
}
// The classification of the current generation, read once. Never throws: an evidence read that fails is the unknown state of an unreadable authority.
async function readDiscoveryQueue(env,options={}){
 const now=Number.isFinite(options.now)?options.now:Date.now();
 let evidence;
 try{evidence=await readDiscoveryEvidence(env,{now});}
 catch(error){evidence={observedAt:new Date(now).toISOString(),source:'none',authority:{state:'unavailable',cause:diagnosticErrorCode(error)},published:null,records:DISCOVERY_EVIDENCE_NONE(),unavailable:['authority'],pause:null};}
 return {evidence,queue:discoveryQueueState(evidence,now)};
}
// `options.workflow` (the record, or null for none) is the Workflow state the caller already holds as part of a consistent snapshot; without it the state is
// read here. Only the platform liveness of that record's instance is observed anew. `options.queue` is the shared classification of the same snapshot
// (AIR-598); without it the classification is read here. Whether work is pending or eligible comes only from it, never from the raw continuation reason.
async function discoveryExecutorReadout(env,continuation,options={}){
 const configured='workflow';
 const now=Date.now();
 let stored=null;
 if(Object.hasOwn(options,'workflow'))stored=options.workflow;
 else if(typeof readWorkflowState==='function'){try{stored=(await readWorkflowState(env)).record;}catch{stored={phase:'unknown'};}}
 let liveness=null;
 if(stored?.instanceId&&typeof workflowInstanceStatus==='function'&&typeof env?.DISCOVERY_WORKFLOW?.get==='function')liveness=await workflowInstanceStatus(env.DISCOVERY_WORKFLOW,stored.instanceId);
 const facts=typeof workflowReadoutFacts==='function'?workflowReadoutFacts(stored,liveness,now):{active:!!stored&&['starting','running','waiting','uncertain'].includes(stored?.phase),stalled:false,alive:false,dead:false,recoveryDue:stored?.recovery?.dueAt||null,recoveryWaiting:false,quarantined:false,updatedAt:stored?.updatedAt||null};
 // AIR-598: pending is "not proven empty" (work owed or unknown) and eligible is the policy's "progress allowed now", both from the shared classification.
 // A `chunk_budget` gate left on a drained series is neither: the series is proven empty and nothing is pending or degraded because of it.
 const queue=options.queue||(await readDiscoveryQueue(env,{now})).queue;
 const pending=queue.owed!==false;
 const terminal=stored?.phase==='stopped'&&['complete','backlog_empty','stale_generation','executor_not_workflow'].includes(stored.reason);
 const stoppedWithBacklog=stored?.phase==='stopped'&&pending&&!terminal;
 let owner='none';
 if(facts.dead)owner='none';
 else if(liveness==='unknown')owner='unknown';
 else if(facts.alive&&facts.active)owner='workflow';
 else if(facts.active&&!facts.stalled&&liveness==null)owner='workflow';
 // AIR-534: a stopped series whose recovery is due and nobody alive has taken over is overdue, whatever the queue says; it is never reported as healthy.
 const recoveryOverdue=stored?.phase==='stopped'&&pending&&!terminal&&!facts.alive&&Number.isFinite(Date.parse(facts.recoveryDue||''))&&Date.parse(facts.recoveryDue)<=now;
 // AIR-534 scope 3: how late the due recovery is; more than five minutes is an operational incident (the fast tick should have acted within about one tick).
 const recoveryOverdueMs=recoveryOverdue?now-Date.parse(facts.recoveryDue):null;
 const recoveryState=recoveryOverdue?'overdue':facts.recoveryWaiting?'waiting':'none';
 const degraded=recoveryOverdue||stored?.phase==='uncertain'||stored?.phase==='unknown'||liveness==='unknown'||!!facts.stalled||stoppedWithBacklog||!!facts.recoveryWaiting||!!facts.quarantined||!!(facts.dead&&pending);
 return {configured,owner,programmeRunId:stored?.programmeRunId||continuation?.programmeRunId||null,instanceId:stored?.instanceId||null,series:Number.isInteger(stored?.series)?stored.series:null,phase:stored?.phase||null,waitingUntil:stored?.waitingUntil||null,waitingReason:stored?.reason||null,lastProgress:stored?.lastProgress||null,lastUsefulProgressAt:stored?.lastUsefulProgressAt||null,chunks:Number.isInteger(stored?.chunksThisInstance)?stored.chunksThisInstance:null,recovery:stored?.recovery||null,pending,eligible:queue.eligible===true,degraded,recoveryOverdue,recoveryOverdueMs,recoveryState,recoveryIncident:recoveryOverdue&&recoveryOverdueMs>300000,stalled:!!facts.stalled,recoveryDue:facts.recoveryDue||null,liveness,updatedAt:facts.updatedAt||null,budget:typeof discoveryWorkflowChunkLimit==='function'?{externalSeries:discoveryChunkBudget(),instanceChunkLimit:discoveryWorkflowChunkLimit()}:null};
}
async function resolveDiscoveryRequest(env,execution,body,caller='http'){
 const started=Date.now(),step=continuationStep(caller,'/api/enrichment/discovery/resolve',null);
 // A recovery report or refusal must not write the diagnostics ring. The ring is stored only once a confirm
 // has passed the gate and is about to take the lease.
 const recoveryRequested=body?.recovery==='interrupted';
 let persistStep=!recoveryRequested;
 await openContinuationStep(env,step,persistStep);
 let response;
 try{
  if(body.limit!==undefined&&(!Number.isInteger(body.limit)||body.limit<1||body.limit>24)){step.branch='invalid_limit';response=json({error:'Invalid limit'},400);}
  else if(body.recovery!==undefined&&body.recovery!=='interrupted'){step.branch='invalid_recovery';response=json({error:'Invalid recovery'},400);}
  else if(body.recovery==='interrupted'&&body.chunks!==undefined&&body.chunks!==0){step.branch='invalid_recovery';response=json({error:'Invalid recovery'},400);}
  else{
   const report=await loadJSON(env,'programme.json');
   const recovery=body.recovery==='interrupted';
   let authority=null;
   if(recovery&&typeof DiscoveryAuthority!=='undefined'){try{authority=await DiscoveryAuthority.readAuthority(env);}catch{authority={unavailable:true};}}
   const authorityCause=authority?.unavailable?'authority_unavailable':authority?.transfer==='loading'?'authority_loading':null;
   if(!report?.films){step.branch='no_programme';response=json({error:'No programme'},409);}
   else if(recovery){step.branch='recovery_refused';response=json({recovery:{permit:'refused',reason:'owner_investigation',cause:'executor_workflow',budget:null,proof:null},discovery:{state:'paused',nextAction:'stop',reason:'interrupted',remainingChunks:null},diagnostic:step.diagnostic});}
   else{step.branch='delegated';const presented=await presentContinuationDiscovery(env);step.discovery=discoverySummary(presented.discovery);response=json({...presented,diagnostic:step.diagnostic});}
  }
 }catch(e){await closeContinuationStep(env,step,started,null,e,persistStep);throw e;}
 await closeContinuationStep(env,step,started,response,null,persistStep);
 return response;
}
// The first catalog entry, in insertion order, whose id is `id`: Object.values(catalog).find without copying the catalog.
function catalogFilmById(catalog,id){
 for(const key in catalog||{}){const film=catalog[key];if(String(film?.id)===id)return film;}
 return undefined;
}
// AIR-921: the public rows of the next hot predictions. A legacy queue names catalog ids, looked up directly. A computed queue (the `film_id` Predictions route) names canonical `film.id`s, which
// are not catalog keys: each is resolved by the one identity contract (pair veto) to its authorized public spellings, exactly one catalog Film must carry one of them, and the identity is fenced
// again after the composition. Anything else (unresolved, retired, conflicting, no or several catalog Films, a moved identity) keeps the canonical id with typed-unknown fields, never a guess.
// AIR-858: `hot` is the queue's own lane, not a fact of the catalog Film. Both routes of `pipelineQueueRead` pass hot-lane ids only, so every row is hot, also one whose Film is unknown; no show field is read.
async function nextHotRows(env,queue,nextIds,catalog){
 const ids=(nextIds||[]).slice(0,5);
 const fields=f=>({title:f?.title||null,tmdbId:f?.tmdbId||null,hot:true,discoveredAt:f?.discoveredAt||null});
 if(!queue?.computed)return ids.map(id=>({filmId:id,...fields(catalogFilmById(catalog,id))}));
 const unknown=(id,identity)=>({filmId:id,...fields(undefined),identity});
 if(!ids.length)return [];
 if(typeof FilmAggregateResolver==='undefined'||typeof FilmAggregate==='undefined')return ids.map(id=>unknown(id,'identity_unavailable'));
 const budget=FilmAggregateResolver.createStatementBudget(6+ids.length*(FilmAggregateResolver.IDENTITY_MAX_ROUNDS+3));
 let results;
 try{({results}=await FilmAggregateResolver.resolveFilmIdentityBatch(env,ids,{budget,pairVeto:true}));}catch{return ids.map(id=>unknown(id,'identity_unavailable'));}
 const rows=ids.map((id,index)=>{
  const resolution=results?.[index];
  if(!resolution||resolution.verdict!=='found'||resolution.filmId!==id)return {row:unknown(id,resolution?.verdict==='redirected'?'redirected':resolution?.verdict==='absent'?'unresolved':'identity_unknown')};
  const films=[...new Set(FilmAggregate.aliases(resolution).storageIds.map(key=>catalogFilmById(catalog,key)).filter(Boolean))];
  if(films.length!==1)return {row:unknown(id,films.length?'catalog_conflict':'not_in_catalog'),resolution};
  return {row:{filmId:id,...fields(films[0]),identity:'proven'},resolution};
 });
 const captures=new Map();
 for(const item of rows)if(item.row.identity==='proven'&&item.resolution.capture)captures.set(item.resolution.capture.digest,item.resolution.capture);
 const moved=new Set();
 if(captures.size){
  const fence=FilmAggregateResolver.createStatementBudget(captures.size*FilmAggregateResolver.IDENTITY_FENCE_STATEMENTS);fence.reserve(fence.limit);
  const list=[...captures.values()];
  let closed;try{closed=await FilmAggregateResolver.fenceFilmIdentities(env,list.map(capture=>({keys:capture.keys,digest:capture.digest,generation:capture.generation})),fence);}catch{closed=[];}
  list.forEach((capture,index)=>{if(!closed[index]?.ok)moved.add(capture.digest);});
 }
 for(const item of rows)if(item.row.identity==='proven'&&(!item.resolution.capture||moved.has(item.resolution.capture.digest)))item.row=unknown(item.row.filmId,'identity_moved');
 return rows.map(item=>item.row);
}
// AIR-430. The operational status of Discovery: what an operator or a monitor needs while writers commit continuously. It reads only the small
// authoritative records (one consistent D1 snapshot of the authority row, status, continuation, workflow, lease and projector window; the same
// small R2 objects outside D1 authority), never the ledger, the decisions or the catalog, never TMDB, and it writes nothing. The backlog is only
// what the last checkpoints stored, each fact with its own time, source and programme generation (`known`, `stale` once older than OPERATIONAL_STALE_MS,
// `foreign` when it belongs to another programme, `unknown` without a time); no exact figure is computed. A record that cannot be read is named in `unavailable`; it is never filled from another source. The detailed view
// (`discoveryPipelineStatus`) keeps its snapshot fence and may be refused with `discovery_fence` while Discovery commits.
const OPERATIONAL_STALE_MS=3*3600000;
const operationalNumber=value=>Number.isFinite(value)&&value>=0?value:null;
async function discoveryOperationalStatus(env){
 const now=Date.now();
 // AIR-598: the records come from the shared reader, and the queue block is the shared classification of exactly this snapshot.
 const evidence=await readDiscoveryEvidence(env,{now});
 const {source,authority,records}=evidence,unavailable=[...evidence.unavailable];
 const queue=discoveryQueueState(evidence,now);
 const continuation=records.continuation,last=records.status,published=authority.publishedProgrammeRunId||null;
 const health=healthSummary(continuationHealth(continuation,records.lease,last,now,published));
 const running=continuation?.stage==='running';
 const contract=discoveryContract(continuation,running?runningOverride(continuationHealth(continuation,records.lease,last,now,published)):{});
 // The backlog is two stored facts, each with its own time and programme generation, never one figure with the newest of the two times: the
 // chunk budget the continuation holds, and the ledger counts the last chunk stored. A fact of another programme than the published (or current) one is
 // `foreign` and its values are withheld; one without a time is `unknown`; one older than OPERATIONAL_STALE_MS is `stale` and keeps its own time.
 const current=published||authority.programmeRunId||continuation?.programmeRunId||null;
 const fact=(record,at,values)=>{
  const observed=Date.parse(at||''),run=record?.programmeRunId||null;
  if(!record)return {state:'unknown',source:null,observedAt:null,ageMs:null,programmeRunId:null,...Object.fromEntries(Object.keys(values).map(key=>[key,null]))};
  const base={source:null,observedAt:Number.isFinite(observed)?new Date(observed).toISOString():null,ageMs:Number.isFinite(observed)?Math.max(0,now-observed):null,programmeRunId:run};
  const blank=Object.fromEntries(Object.keys(values).map(key=>[key,null]));
  if(current&&run&&run!==current)return {state:'foreign',...base,...blank};
  if(!Number.isFinite(observed)||!Object.values(values).some(value=>value!==null))return {state:'unknown',...base,...blank};
  return {state:now-observed>OPERATIONAL_STALE_MS?'stale':'known',...base,...values};
 };
 const backlog={
  chunks:{...fact(continuation,continuation?.at,{remainingChunks:operationalNumber(continuation?.remainingChunks)}),source:'continuation'},
  ledger:{...fact(last,last?.finishedAt||null,{remaining:operationalNumber(last?.remaining),cheapRemaining:operationalNumber(last?.cheapRemaining)}),source:'status'},
 };
 let executor={configured:'workflow'};
 // The executor facts come from the Workflow record of the same snapshot; only the platform liveness of that instance is observed now, and says so.
 {try{executor=await discoveryExecutorReadout(env,continuation,{workflow:records.workflow,queue});executor={...executor,workflowSource:'snapshot'};if(executor.liveness!=null)executor.livenessObserved={at:new Date(now).toISOString(),source:'workflow_binding',atomicWithSnapshot:false};}catch{executor={configured:executor.configured,owner:'unknown',degraded:true};unavailable.push('executor');}}
 return {view:'operational',schemaVersion:1,observedAt:new Date(now).toISOString(),source,authority:{state:authority.state,mode:authority.mode??null,cutover:authority.cutover??null,transfer:authority.transfer??null,generation:authority.generation??null,cause:authority.cause||null},
  programmeRunId:published||continuation?.programmeRunId||null,publishedProgrammeRunId:published,
  // The exclusive projector window is retired (AIR-1064). The field stays a constant until the next version of this view.
  projectorWindow:{state:'idle',expiresAt:null},
  discovery:{state:contract.state,reason:contract.reason,nextAction:contract.nextAction,remainingChunks:contract.remainingChunks,nextCatchUpAt:contract.nextCatchUpAt,retryAt:contract.retryAt},
  continuationHealth:health,lease:records.lease?{liveUntil:Number.isFinite(records.lease.expiresAt)&&records.lease.expiresAt>0?new Date(records.lease.expiresAt).toISOString():null,live:records.lease.expiresAt>now}:null,
  lastCheckpoint:continuation?{stage:continuation.stage||null,reason:continuation.reason??null,at:continuation.at||null,programmeRunId:continuation.programmeRunId||null,failedAt:continuation.stage==='error'?diagnosticFailedAt(continuation):null,failureKind:continuation.stage==='error'?diagnosticFailureKind(continuation):null,failureConstraint:continuation.stage==='error'?diagnosticFailureConstraint(continuation):null}:null,
  lastChunk:last?{stage:typeof last.stage==='string'?last.stage.slice(0,40):null,checked:operationalNumber(last.checked),remaining:operationalNumber(last.remaining),finishedAt:typeof last.finishedAt==='string'?last.finishedAt:null}:null,
  backlog,queue,executor,unavailable:[...new Set(unavailable)],
  detailed:{view:'detailed',note:'The detailed view reads the whole ledger under a snapshot fence and can be refused with discovery_fence while Discovery commits; that is not a failure of Discovery.'}};
}
// A computed queue reports an unproven count as null; only the legacy document's absent counter means zero.
function queueCount(queue,field){return queue?.computed?(queue[field]??null):(queue?.[field]??0);}
async function discoveryPipelineStatus(env){
 const pinned=await pinEpg(env);
 // AIR-344: the small records are read together; the decisions, the ledger and the catalog one after another, and the
 // ledger is streamed and counted without keeping its items, so no two large documents are held at once.
 const [last,{queue,nextIds},continuation,scorePreview,continuationDiagnostics,lease]=await Promise.all([loadJSON(pinned,'epg/discovery-status.json'),pipelineQueueRead(env,pinned),loadJSON(pinned,'epg/resolver-continuation.json'),loadJSON(env,DISCOVERY_SCORE_PREVIEW_KEY),loadJSON(env,CONTINUATION_DIAGNOSTICS_KEY),loadJSON(env,DISCOVERY_LEASE_KEY)]);
 const authority=typeof DiscoveryAuthority!=='undefined'?await DiscoveryAuthority.readAuthority(env):null;
 const decisionsMap=authority?.ready?{}:await loadJSON(pinned,'epg/discovery-resolution.json')||{};
 const {source,counts,statuses,confirmed}=await ledgerStatusAggregates(pinned,decisionsMap,Date.now());
 const catalog=await loadJSON(pinned,'epg/discovered-films.json');
 // AIR-154: the raw record cannot tell a live writer from an orphan; the derived health can.
 const continuationHealthReport=healthSummary(continuationHealth(continuation,lease,last,Date.now(),pinned.epgPin?.programmeRunId||null));
 let interruptedRecovery=null;
 if(continuation?.reason==='interrupted'){
  try{interruptedRecovery=await interruptedRecoveryFacts(env,{now:Date.now(),current:continuation,lease,published:pinned.epgPin?.programmeRunId||null,programmeRunId:(await loadJSON(env,'programme.json'))?.runId??null,admission:{kind:'report'}});}
  catch{interruptedRecovery={permit:'refused',reason:'owner_investigation',cause:'unreadable',budget:null,proof:null};}
 }
 const pipeline={schemaVersion:2,programmeRunId:source?.programmeRunId||null,updatedAt:source?.updatedAt||null,candidates:counts.ledgerTotal,rawCandidates:counts.ledgerTotal,latestRawCandidates:source?.rawCandidates??null,latestFilteredNonMovies:source?.filteredNonMovies??null,filteredNonMovies:counts.rejectedNonfilm,checked:Object.values(statuses).reduce((a,b)=>a+b,0),pending:counts.currentUnresolved,unresolved:counts.currentUnresolved,ready:counts.readyNow,...counts,confirmedFilms:confirmed.size,verifiedFilms:Object.keys(catalog||{}).length,hot:queueCount(queue,'hotCount'),cold:queueCount(queue,'coldCount'),queuedForPrediction:queueCount(queue,'pendingCount'),hotQueuedForPrediction:queueCount(queue,'priorityCount'),predicted:queueCount(queue,'hotPredicted'),coldWithoutPrediction:queueCount(queue,'coldWithoutPrediction'),nextHotPredictions:await nextHotRows(env,queue,nextIds,catalog),statuses,scoringPreview:scorePreviewSummary(scorePreview,pinned.epgPin?.programmeRunId||source?.programmeRunId||null),lastBatch:last||null,continuation:continuation||null,continuationHealth:continuationHealthReport,continuationDiagnostics:continuationDiagnostics||null};
 if(interruptedRecovery)pipeline.interruptedRecovery=interruptedRecovery;
 // AIR-598: the detailed view classifies the small records it already read (under its own fence) with the shared rule, plus the Workflow record and the
 // EPG-priority pause read on their own; it adds no snapshot batch of its own.
 let workflowRecord=null;const unavailable=[];
 if(typeof readWorkflowState==='function'){try{workflowRecord=(await readWorkflowState(env)).record;}catch{workflowRecord={phase:'unknown'};unavailable.push('workflow');}}
 const pause=authority?.ready?await readDiscoveryGatePause(env,Date.now()):null;
 const evidence={observedAt:new Date().toISOString(),source:authority?.ready?'d1_detailed':'r2_objects',authority:{state:authority?.ready?(authority.transfer==='loading'?'loading':'ready'):'r2'},
  published:(authority?.ready?authority.publishedProgrammeRunId:pinned.epgPin?.programmeRunId)||null,records:{status:last,continuation,workflow:unavailable.length?null:workflowRecord,lease,window:null},unavailable,pause};
 const queueState=discoveryQueueState(evidence);
 // The detailed body is a function of what is stored (it carries no read time); the operational view is the one with `observedAt`.
 const {observedAt:_readAt,...storedQueue}=queueState;
 pipeline.discoveryQueue=storedQueue;
 pipeline.discoveryExecutor=await discoveryExecutorReadout(env,continuation,{workflow:workflowRecord,queue:queueState});
 return pipeline;
}
globalThis.discoveryContinuationAfterChunk=continuationAfterChunk;
globalThis.discoveryContinuationDecision=continuationDecision;
