// Letterboxd Diary viewing history (AIR-51, ADR 0049; the recent window is ADR 0067): one entry per diary row that
// carries a viewing id, otherwise one entry per film and day that counts its viewings (a lower bound unless one page
// proved it), kept apart from the current actualRating. A run reads the profile RSS feed once (ADR 0275), same origin, no
// retry and no challenge handling. A viewing is never itself the rating fact, and absence from the diary never means "not watched".
// LETTERBOXD_DIARY_HISTORY is retired (ADR 0075): enabled is the permanent capability and does not read a binding.
// Contract: docs/reference/integrations/letterboxd-diary-history.md.
// Concatenated into the Worker like the other server modules: one global, no exports.
const LetterboxdDiary=(()=>{
 const KEYS={history:'letterboxd/diary/history.json',state:'letterboxd/diary/state.json'};
 const MAX_CHANGES=10;
 const enabled=()=>true;
 const HEADERS={'User-Agent':'Mozilla/5.0 (compatible; WatchlistAirtime/1.0)','Accept':'application/rss+xml','Accept-Language':'en-US,en;q=0.9'};
 const feedUrl=username=>`https://letterboxd.com/${username}/rss/`;
 // ADR 0275: the routine read is the profile feed. Only an item with a `letterboxd:watchedDate` is a viewing; every other item (a list, a review without a date) is ignored.
 // The `guid` number of a `letterboxd-watch-` item is the viewing id. A `letterboxd-review-` number is not verified to be one, so `review` marks it for the stricter merge rule.
 const XML_ENTITIES={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
 const unxml=text=>String(text).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,(whole,name)=>{if(name[0]!=='#')return XML_ENTITIES[name.toLowerCase()];const code=name[1]==='x'||name[1]==='X'?parseInt(name.slice(2),16):Number(name.slice(1));return code<=0x10ffff?String.fromCodePoint(code):whole;});
 const xmlEscape=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
 const calendar=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&new Date(Date.parse(value+'T00:00:00Z')||0).toISOString().slice(0,10)===value?value:null;
 // {recognized, items, rows}: `recognized` only for a complete RSS document; a truncated one is not read. CDATA (review text) becomes plain text first, so markup inside it can never pose as a field or an item.
 function parseFeed(xml){
  const text=String(xml).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,(whole,inner)=>xmlEscape(inner));
  if(!/<rss[\s>]/.test(text)||!/<\/rss>\s*$/.test(text)||/<!\[CDATA\[/.test(text))return {recognized:false,items:0,rows:[]};
  const rows=[];let items=0;
  for(const match of text.matchAll(/<item>([\s\S]*?)<\/item>/g)){
   items++;
   const field=name=>{const found=match[1].match(new RegExp('<'+name+'(?:\\s[^>]*)?>([^<]*)</'+name+'>'));return found?unxml(found[1]).trim():null;};
   const watchedDate=calendar(field('letterboxd:watchedDate')||'');if(!watchedDate)continue;
   const guid=(field('guid')||'').match(/^letterboxd-(watch|review)-(\d{1,20})$/);
   const movie=field('tmdb:movieId'),tv=field('tmdb:tvId'),stars=Number(field('letterboxd:memberRating')),rewatch=field('letterboxd:rewatch'),year=Number(field('letterboxd:filmYear'));
   let slug=null;try{const link=new URL(field('link'));if(link.origin==='https://letterboxd.com')slug=link.pathname.match(/^\/[A-Za-z0-9_-]+\/film\/([a-z0-9][a-z0-9-]*)\/(?:\d+\/)?$/i)?.[1].toLowerCase()??null;}catch{}
   rows.push({lid:null,slug,watchedDate,ratingAtEntry:stars>=0.5&&stars<=5&&stars*2%1===0?stars:null,rewatch:rewatch==='Yes'?true:rewatch==='No'?false:'unknown',viewingId:guid?guid[2]:null,review:guid?.[1]==='review',
    mediaType:tv!==null?'tv':'movie',tvId:/^[1-9]\d{0,11}$/.test(tv||'')?tv:null,tmdb:tv===null&&/^[1-9]\d{0,11}$/.test(movie||'')?movie:null,title:field('letterboxd:filmTitle')||null,year:Number.isInteger(year)&&year>=1888&&year<=2100?year:null});
  }
  return {recognized:true,items,rows};
 }
 // The entry key. A row with a viewing id is its own entry. A row without one cannot be told apart from another viewing
 // of the same film on the same day, so it belongs to a day entry, `day:<lid:…|slug:…>|<date>`, that counts viewings.
 // Rows without an identity or a date have no key and are not stored.
 function keyRows(rows){
  return rows.map(row=>{
   if(row.viewingId)return {...row,key:'viewing:'+row.viewingId,keyBasis:'viewing_id'};
   const identity=row.lid?'lid:'+row.lid:row.slug?'slug:'+row.slug:null;
   if(!identity||!row.watchedDate)return {...row,key:null,keyBasis:null};
   return {...row,key:'day:'+identity+'|'+row.watchedDate,keyBasis:'identity_date'};
  });
 }
 const usable=row=>row.key!=null;
 // Day groups of one page. Pages are separate requests, not one snapshot: a row added between two requests repeats on
 // the next page and a removed one is skipped, so a count is never summed across pages. The count is certain only when
 // the one page holds the whole day: rows of the same date cannot continue above it (unless it is page 1) or below it
 // (unless it is the last diary page). Otherwise the group may be cut at the edge and its count is a lower bound.
 function dayGroups(rows,{page,last:lastPage}){
  const groups=new Map(),first=rows[0]?.watchedDate,last=rows.at(-1)?.watchedDate;
  for(const row of rows.filter(row=>row.keyBasis==='identity_date')){
   const group=groups.get(row.key)||{key:row.key,lid:row.lid,slug:row.slug,watchedDate:row.watchedDate,count:0,ratings:[],rewatch:[]};
   group.count++;group.ratings.push(row.ratingAtEntry);group.rewatch.push(row.rewatch);if(!group.lid&&row.lid)group.lid=row.lid;groups.set(row.key,group);
  }
  for(const group of groups.values()){
   const top=page===1||first!==group.watchedDate,bottom=lastPage||last!==group.watchedDate;
   group.certain=top&&bottom;
   group.rewatchRows=group.rewatch.filter(value=>value===true).length;group.rewatchUnknownRows=group.rewatch.filter(value=>value==='unknown').length;
   group.rewatchValue=group.rewatch.some(value=>value===true)?true:group.rewatch.every(value=>value===false)?false:'unknown';
  }
  return [...groups.values()];
 }
 const newEntry=(fields,observedAt,page)=>({source:'letterboxd_diary',firstObservedAt:observedAt,observedAt,page,changes:[],...fields});
 function withChanges(stored,changes,observedAt,page){
  const next={...stored,observedAt,page};for(const change of changes)next[change.field]=change.to;
  if(changes.length)next.changes=[...stored.changes,...changes].slice(-MAX_CHANGES);
  return next;
 }
 // Merge into the history. Viewing-id rows: one entry each; a known id keeps its identity and date (a disagreeing row is
 // a conflict and changes nothing); a changed rating or re-watch marker is a recorded change. Day groups: the viewing
 // count only grows (absence proves nothing), a certain count marks the entry certain, and a certain count below the
 // stored one, certain or not, is a conflict that changes nothing. A count grown by an uncertain read is uncertain again.
 // Ratings and the re-watch rows of a day entry follow its latest certain read; an uncertain read only raises the
 // re-watch rows, a lower bound like the count.
 function mergeRows(history,rows,groups,observedAt,page,tally){
  for(const row of rows.filter(row=>row.keyBasis==='viewing_id')){
   tally.seen.add(row.key);const stored=history.entries[row.key];
   if(!stored){history.entries[row.key]=newEntry({key:row.key,keyBasis:'viewing_id',viewingId:row.viewingId,identity:row.lid?{type:'letterboxd_lid',value:row.lid}:null,aliases:row.slug?[{type:'letterboxd_slug',value:row.slug,firstObservedAt:observedAt}]:[],
    watchedDate:row.watchedDate,viewings:1,viewingsCertain:true,ratingAtEntry:row.ratingAtEntry,ratingsAtEntry:[row.ratingAtEntry],rewatch:row.rewatch},observedAt,page);tally.added.add(row.key);continue;}
   if(row.lid&&stored.identity&&stored.identity.value!==row.lid||row.watchedDate&&stored.watchedDate&&stored.watchedDate!==row.watchedDate){tally.conflicts.add(row.key);continue;}
   const changes=[];
   if(row.ratingAtEntry!==stored.ratingAtEntry)changes.push({field:'ratingAtEntry',from:stored.ratingAtEntry,to:row.ratingAtEntry,observedAt},{field:'ratingsAtEntry',from:stored.ratingsAtEntry,to:[row.ratingAtEntry],observedAt});
   if(row.rewatch!=='unknown'&&row.rewatch!==stored.rewatch)changes.push({field:'rewatch',from:stored.rewatch,to:row.rewatch,observedAt});
   const next=withChanges(stored,changes,observedAt,page);
   if(!stored.identity&&row.lid)next.identity={type:'letterboxd_lid',value:row.lid};
   if(row.slug&&!stored.aliases.some(alias=>alias.value===row.slug))next.aliases=[...stored.aliases,{type:'letterboxd_slug',value:row.slug,firstObservedAt:observedAt}];
   if(changes.length)tally.updated.add(row.key);
   history.entries[row.key]=next;
  }
  for(const group of groups){
   tally.seen.add(group.key);const stored=history.entries[group.key];
   const fields={viewings:group.count,viewingsCertain:group.certain,ratingAtEntry:group.count===1?group.ratings[0]:null,ratingsAtEntry:group.ratings,rewatch:group.rewatchValue,rewatchRows:group.rewatchRows,rewatchUnknownRows:group.rewatchUnknownRows};
   if(!stored){history.entries[group.key]=newEntry({key:group.key,keyBasis:'identity_date',viewingId:null,identity:group.lid?{type:'letterboxd_lid',value:group.lid}:null,aliases:group.slug?[{type:'letterboxd_slug',value:group.slug,firstObservedAt:observedAt}]:[],watchedDate:group.watchedDate,...fields},observedAt,page);tally.added.add(group.key);continue;}
   if(group.certain&&group.count<stored.viewings){tally.conflicts.add(group.key);continue;}
   const changes=[];
   if(group.count>stored.viewings)changes.push({field:'viewings',from:stored.viewings,to:group.count,observedAt});
   if(group.certain&&!stored.viewingsCertain)changes.push({field:'viewingsCertain',from:false,to:true,observedAt});
   if(!group.certain&&stored.viewingsCertain&&group.count>stored.viewings)changes.push({field:'viewingsCertain',from:true,to:false,observedAt});
   if(!group.certain&&group.rewatchRows>(stored.rewatchRows||0))changes.push({field:'rewatchRows',from:stored.rewatchRows||0,to:group.rewatchRows,observedAt});
   if(group.certain){
    for(const field of ['rewatchRows','rewatchUnknownRows'])if(fields[field]!==stored[field])changes.push({field,from:stored[field],to:fields[field],observedAt});
    if(fields.ratingAtEntry!==stored.ratingAtEntry)changes.push({field:'ratingAtEntry',from:stored.ratingAtEntry,to:fields.ratingAtEntry,observedAt});
    if(JSON.stringify(fields.ratingsAtEntry)!==JSON.stringify(stored.ratingsAtEntry))changes.push({field:'ratingsAtEntry',from:stored.ratingsAtEntry,to:fields.ratingsAtEntry,observedAt});
    if(fields.rewatch!=='unknown'&&fields.rewatch!==stored.rewatch)changes.push({field:'rewatch',from:stored.rewatch,to:fields.rewatch,observedAt});
   }
   const next=withChanges(stored,changes,observedAt,page);
   if(!stored.identity&&group.lid)next.identity={type:'letterboxd_lid',value:group.lid};
   if(group.slug&&!stored.aliases.some(alias=>alias.value===group.slug))next.aliases=[...stored.aliases,{type:'letterboxd_slug',value:group.slug,firstObservedAt:observedAt}];
   if(changes.some(change=>!['viewingsCertain','rewatchRows','rewatchUnknownRows'].includes(change.field)))tally.updated.add(group.key);
   history.entries[group.key]=next;
  }
 }
 const sameFilmAs=survivors=>{const film=id=>survivors.get(id)||id;return (entry,row)=>!!(entry.filmId&&row.filmId&&film(entry.filmId)===film(row.filmId))||!!row.lid&&entry.identity?.value===row.lid;};
 // ADR 0292 section 5 (it changes ADR 0275 decision 3): a feed item with a new viewing id for a Film and date that have a `day:` entry takes one viewing over from it. The entry loses one
 // and is removed at zero, so the count of that day stays as it was. Which of its rows the item is cannot be told, so their ratings are no longer attributed.
 function takeOverFromDayEntry(entry,item={}){
  if(entry?.keyBasis!=='identity_date')throw new TypeError('not a day entry');
  const viewings=entry.viewings-1;
  if(viewings<1)return null;
  let rewatchRows=entry.rewatchRows??0,rewatchUnknownRows=entry.rewatchUnknownRows??0;
  if(item.rewatch===true&&rewatchRows>0)rewatchRows--;
  else if(rewatchUnknownRows>0)rewatchUnknownRows--;
  rewatchRows=Math.min(rewatchRows,viewings);
  rewatchUnknownRows=Math.min(rewatchUnknownRows,viewings-rewatchRows);
  return {...entry,viewings,ratingAtEntry:null,ratingsAtEntry:Array(viewings).fill(null),rewatchRows,rewatchUnknownRows,rewatch:rewatchUnknownRows?'unknown':rewatchRows===viewings?true:rewatchRows===0?false:'unknown'};
 }
 // Run BEFORE mergeRows on the history being merged: every accepted new item takes over one viewing of a `day:` entry of its Film and date, when one is left.
 function takeOverDayEntries(history,rows,survivors=new Map()){
  const sameFilm=sameFilmAs(survivors);
  for(const row of rows){
   if(history.entries[row.key])continue;
   const found=Object.entries(history.entries).find(([,entry])=>entry.keyBasis==='identity_date'&&entry.watchedDate===row.watchedDate&&sameFilm(entry,row));
   if(!found)continue;
   const rest=takeOverFromDayEntry(found[1],row);
   if(rest)history.entries[found[0]]=rest;else delete history.entries[found[0]];
  }
 }
 // ADR 0275 decision 3, run BEFORE mergeRows: a feed item whose key is not stored conflicts, and changes nothing, when it is a review item, its Film and date have an entry and no
 // `day:` entry has a viewing left for it (its number is not verified to be a viewing id). A key stored under another Film conflicts too. A stored entry names its Film by `filmId`, or else by its lid.
 function feedConflicts(history,rows,survivors=new Map()){
  const stored=Object.values(history.entries||{}),out=new Set(),taken=new Map();
  const sameFilm=sameFilmAs(survivors);
  for(const row of rows){
   const own=history.entries[row.key];
   if(own){if(own.filmId&&row.filmId&&!sameFilm(own,row))out.add(row.key);continue;}
   const same=stored.filter(entry=>entry.watchedDate===row.watchedDate&&sameFilm(entry,row));
   const day=same.find(entry=>entry.keyBasis==='identity_date'&&(taken.get(entry)||0)<(entry.viewings||1));
   if(day)taken.set(day,(taken.get(day)||0)+1);
   else if(row.review&&same.length)out.add(row.key);
  }
  return out;
 }
 // ADR 0275 decision 6: the history is not empty, no viewing id of the feed is stored and no item of it is a viewing a `day:` entry already holds (ADR 0292: the archive import
 // stores such entries, and the read is continuous with them). Returns the dates of the hole, else null. `resolved` are the items with their Film.
 function feedGap(history,rows,resolved=[],survivors=new Map()){
  const entries=Object.values(history?.entries||{});if(!entries.length||!rows.length)return null;
  const ids=new Set(rows.map(row=>row.viewingId).filter(Boolean));
  if(entries.some(entry=>entry.viewingId&&ids.has(String(entry.viewingId))))return null;
  const sameFilm=sameFilmAs(survivors);
  if(resolved.some(row=>entries.some(entry=>entry.keyBasis==='identity_date'&&entry.watchedDate===row.watchedDate&&sameFilm(entry,row))))return null;
  const dates=list=>list.map(item=>item.watchedDate).filter(Boolean).sort(),feed=dates(rows);
  return {lastStoredDate:dates(entries).at(-1)??null,feedOldestDate:feed[0]??null,feedNewestDate:feed.at(-1)??null};
 }
 // Per-film aggregates from confirmed entries only: viewings summed over entries, the latest watched date, rows marked as
 // re-watches. A film with an uncertain day count reports `viewingCountExact: false`; with an uncertain count or a row
 // whose re-watch marker is unknown, `rewatchesExact: false`. Either number is then a lower bound.
 function summarize(history){
  const films={};
  for(const entry of Object.values(history?.entries||{})){
   // ADR 0275: a viewing without a lid is its Film's, under the film id.
   const id=entry.identity?.value??entry.filmId;if(!id)continue;const film=films[id]||(films[id]={viewingCount:0,viewingCountExact:true,lastWatchedAt:null,rewatches:0,rewatchesExact:true});
   const day=entry.keyBasis==='identity_date';
   film.viewingCount+=entry.viewings||1;if(entry.viewingsCertain===false)film.viewingCountExact=false;
   film.rewatches+=day?entry.rewatchRows||0:entry.rewatch===true?1:0;
   if(entry.viewingsCertain===false||(day?entry.rewatchUnknownRows!==0:entry.rewatch==='unknown'))film.rewatchesExact=false;
   if(!film.lastWatchedAt||entry.watchedDate>film.lastWatchedAt)film.lastWatchedAt=entry.watchedDate;
  }
  return films;
 }
 const emptyHistory=()=>({schemaVersion:1,entries:{}});
 // What the feed just read shows about one Film (ADR 0067, ADR 0275 decision 5). `ref` names it for the fact writer and the run: its lid, else `tmdb_<n>`. The candidate day is the
 // Film's latest watched date in the read. The feed order is not documented, so the rating of that day is the one of the highest viewing id that shows one; an older day never stands in.
 // `history` is unused: the read is the evidence. The observation time is the watched date, so a newer observation from any source still wins over it.
 const refOf=row=>row?.lid?String(row.lid):row?.tmdb?'tmdb_'+row.tmdb:'';
 function ratingEvidence(history,refs,page=null){
  const rows=Array.isArray(page?.rows)?page.rows:[],wanted=refs instanceof Set?refs:null,byRef=new Map();
  for(const row of rows){
   const ref=refOf(row);
   if(!ref||!row.watchedDate||wanted&&!wanted.has(ref))continue;
   const list=byRef.get(ref)||[];list.push(row);byRef.set(ref,list);
  }
  const out=[],id=row=>BigInt(row.viewingId||0);
  for(const [ref,list] of byRef){
   const latest=list.reduce((max,row)=>row.watchedDate>max?row.watchedDate:max,'');
   const day=list.filter(row=>row.watchedDate===latest).sort((a,b)=>id(a)<id(b)?1:id(a)>id(b)?-1:0),chosen=day.find(row=>row.ratingAtEntry!=null)||null,first=list[0];
   out.push({ref,lid:first.lid||null,filmId:first.filmId||null,tmdb:first.tmdb||null,title:first.title||null,year:first.year??null,...(list.some(row=>row.mediaType==='tv')?{tv:true}:{}),watchedDate:latest,rating:chosen?chosen.ratingAtEntry:null,ratingState:chosen?'rated':'unrated',sourceRef:'diary:'+(chosen?.key||day.map(row=>row.key).filter(Boolean).join(','))});
  }
  return out.sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:0);
 }
 const outcomeOf=status=>status===403?'blocked':status===429?'rate_limited':'failed';

 // The Diary cursor (`state.json`). Version 1 (no `writer`) is written as before, last writer wins. The merge form
 // (ADR 0060 decision 6, `schemaVersion: 2` with `writer`) is the only form the ratings pipeline accepts (ADR 0161):
 // its progress part is a join (newest = later, oldest = earlier, reachedEnd = either, resumePage = the larger, null
 // once reachedEnd; an absent page counts as page 2) and its diagnostic part (lastOutcome, stopReason, counts, writer)
 // is one record, last writer wins by (lastAttemptAt, writer.runId, writer.step, content). Serialization is canonical,
 // so equal states are equal bytes. `resumePage` and `reachedEnd` stay monotone and are not a fetch plan (ADR 0067):
 // a run reads page 1 only and never sets `reachedEnd`. `coverage.window: recent` is kept once either side has it.
 const emptyState=()=>({schemaVersion:1,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null});
 const cursorMigrated=state=>state?.schemaVersion===2&&!!state.writer&&typeof state.writer==='object';
 const sorted=value=>Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])])):value;
 const later=(a,b)=>a==null?b??null:b==null?a:a>b?a:b,earlier=(a,b)=>a==null?b??null:b==null?a:a<b?a:b;
 const backfillPage=value=>Number.isInteger(value)&&value>=2?value:null;
 function joinProgress(a,b){
  const ca=a?.coverage||{},cb=b?.coverage||{},reachedEnd=ca.reachedEnd===true||cb.reachedEnd===true;
  const pa=backfillPage(a?.resumePage),pb=backfillPage(b?.resumePage);
  // `window: recent` is the page-1 contract (ADR 0067). Once either side has it, the join keeps it: it is not a
  // progress value and it does not clear `reachedEnd` or `resumePage`, which stay monotone and are not a fetch plan.
  const window=ca.window==='recent'||cb.window==='recent'?'recent':null;
  return {coverage:{newestWatchedDate:later(ca.newestWatchedDate??null,cb.newestWatchedDate??null),oldestWatchedDate:earlier(ca.oldestWatchedDate??null,cb.oldestWatchedDate??null),reachedEnd,...(window?{window}:{})},resumePage:reachedEnd||pa==null&&pb==null?null:Math.max(pa??2,pb??2)};
 }
 const diagnosticOrder=state=>[String(state?.lastAttemptAt||''),String(state?.writer?.runId||''),String(state?.writer?.step||''),JSON.stringify(sorted({lastOutcome:state?.lastOutcome??null,stopReason:state?.stopReason??null,counts:state?.counts??null}))];
 function compareDiagnostics(a,b){const x=diagnosticOrder(a),y=diagnosticOrder(b);for(let i=0;i<x.length;i++){if(x[i]<y[i])return -1;if(x[i]>y[i])return 1;}return 0;}
 // Commutative, associative and idempotent over merge-form states; `incoming` without lastAttemptAt (a per-page
 // checkpoint) carries progress only and never wins the diagnostic record.
 function mergeCursor(stored,incoming){
  const winner=compareDiagnostics(incoming,stored)>0?incoming:stored;
  return sorted({schemaVersion:2,...joinProgress(stored,incoming),lastAttemptAt:later(stored?.lastAttemptAt??null,incoming?.lastAttemptAt??null),lastSuccessAt:later(stored?.lastSuccessAt??null,incoming?.lastSuccessAt??null),lastFailureAt:later(stored?.lastFailureAt??null,incoming?.lastFailureAt??null),
   lastOutcome:winner?.lastOutcome??null,stopReason:winner?.stopReason??null,counts:winner?.counts??null,writer:winner?.writer||stored?.writer||incoming?.writer||null});
 }
 async function readCursor(env){
  if(typeof RatingsD1!=='undefined'){const owned=await RatingsD1.readOwned(env,KEYS.state);if(owned.owned)return {object:owned.etag?{etag:owned.etag}:null,state:owned.value};}
  const object=await env.BUCKET.get(KEYS.state);return {object,state:object?await object.json():null};
 }
 const putCursor=async(env,object,value)=>{
  if(typeof RatingsD1!=='undefined'){const owned=await RatingsD1.putOwned(env,KEYS.state,object?.etag??null,value);if(owned.owned)return owned.saved;}
  return env.BUCKET.put(KEYS.state,JSON.stringify(value),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
 };
 // Every cursor write is conditional on the version read, and the rule follows the version found at the write: a
 // version 1 cursor gets this run's state as before; a merge-form cursor gets this run's state merged in, with its
 // writer, so no write of this code turns a migrated cursor back into version 1. `progressOnly` (a per-page checkpoint)
 // writes nothing on a version 1 cursor.
 async function commitCursor(env,read,state,writer,{progressOnly=false}={}){
  let {object,state:current}=read;
  for(let attempt=0;attempt<5;attempt++){
   const next=cursorMigrated(current)?mergeCursor(current,{...state,writer}):progressOnly?null:state;
   if(next==null)return current;
   if(await putCursor(env,object,next)!==null)return next;
   ({object,state:current}=await readCursor(env));
  }
  throw new Error('Diary state changed during write');
 }

 // One run reads the profile feed once and nothing else (ADR 0275; the single-read rule is ADR 0067). A stored `resumePage` and a caller's old checkpoint never select another URL.
 // The viewings are committed before their facts; the state is written last, so a killed run only repeats the same read. Errors are reported, never thrown, and they
 // do not record a success. `reachedEnd` and `resumePage` are kept as stored: this run never sets the first and never moves the second, and neither one plans a read.
 // AIR-263: `trace(phase, edge, fields)` receives compact phase markers; a failing trace never changes the run.
 // `writer {runId, step}` names the writer in a merge-form cursor. `beforePage()` returning false reads nothing
 // (`stopReason: step_budget`) and `next` asks the caller to try this same read again. `onGap(gap)` runs BEFORE the merge, so a `feed_gap` is durable before the history that hides it.
 // `progressWrites` joins the cursor after the read. `onPage` runs after that join; returning false ends the run (`stopReason: lease_lost`) without another request.
 async function syncHistory(env,{now=Date.now(),afterPage=null,trace=null,writer=null,beforePage=null,onPage=null,onGap=null,remaining=()=>Infinity,progressWrites=false}={}){
  const page=1,mark=(phase,edge,fields={})=>{try{trace?.(phase,edge,fields);}catch{}};
  // AIR-951: exactly ONE sanitized receipt (a Worker-log line) per feed read decision, emitted at the fetch boundary: `invoked` is true only once the underlying fetch was called INSIDE the cooldown guard (a guard skip is
  // `invoked:false`, `guard:'cooldown'`); it claims an invocation and an HTTP answer, never wire transmission. `code` is a fixed set (feed_ok, cooldown_skip, transport_error, timeout, body_read_error, status_challenge,
  // http_error, challenge_200_header, challenge_200_body, unrecognized_feed, post_response_error); `httpStatus` and `retryAfter` (header presence only) are kept once a response existed; `headersMs` and
  // `latencyMs` run from the fetch invocation (never from the local storage or coordination work). No URL, user, header value, body or secret; a failing log never changes the run.
  let invoked=false,invokedAt=0,headersMs=null,httpStatus=null,retryAfter=null,receipted=false;
  const receipt=(code,fields={})=>{if(receipted)return;receipted=true;try{console.log(JSON.stringify({event:'upstream_request',caller:'letterboxd-diary',endpoint:'diary_rss',runId:stamp.runId,step:stamp.step,invoked,guard:invoked?null:'cooldown',httpStatus,retryAfter,code,challenge:false,origin:null,headersMs,latencyMs:invoked?Date.now()-invokedAt:null,...fields}));}catch{/* diagnostics never fail a run */}};
  const seen=response=>{httpStatus=response.status;retryAfter=!!response.headers?.get?.('retry-after');headersMs=Date.now()-invokedAt;};
  const startedAt=new Date(now).toISOString(),username=sourceConfig(env).letterboxdUsername;
  const stamp={runId:String(writer?.runId||'unknown'),step:String(writer?.step||'inline')};
  mark('diary_state_load','enter');
  const read=await readCursor(env);
  const previous=read.state||emptyState();
  const counts={pages:0,rows:0,unresolved:0,tv:0,undated:0,overflowSuspected:false};
  const coverage={newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false,...previous.coverage,window:'recent'};
  const tally={seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()};
  const resumePage=Number.isInteger(previous.resumePage)?previous.resumePage:null;
  mark('diary_state_load','exit',{found:previous.lastAttemptAt!=null});
  // AIR-1108 / ADR 0297: the identities of the items left unmatched on this page. They go to the caller only, never into the cursor or the history (ADR 0275).
  const unmatched=[];
  let outcome=null,stopReason=null,firstRows=[],halted=false,parsed=null,blocked=null,gap=null;
  const fail=(kind,reason)=>{outcome=kind;stopReason=reason;};
  if(beforePage&&!await beforePage({page,mode:'recent'})){stopReason='step_budget';halted=true;}
  else{
   try{
    mark('diary_page_fetch','enter',{page});
    // AIR-604 (ADR 0211 decision 5): the shared Letterboxd cooldown; the feed is a Diary-class URL (ADR 0275 decision 7). An enforced cooldown reads nothing and reports the existing non-charging `rate_limited` outcome.
    const coordinator=typeof UpstreamCooldown==='undefined'?null:UpstreamCooldown.createCoordinator(env,{caller:'letterboxd-diary',traffic:false});
    let response;const request=[feedUrl(username),{headers:{...HEADERS},redirect:'manual',signal:AbortSignal.timeout(15000)}];const call=(...args)=>{invoked=true;invokedAt=Date.now();return fetch(...args);};try{response=await(coordinator?coordinator.guard(call):call)(...request);}catch(skip){if(skip?.code!=='upstream_cooldown')throw skip;response=null;blocked=skip;}
    if(response)seen(response);
    if(!response){mark('diary_page_fetch','exit',{page,status:'cooldown'});receipt('cooldown_skip');
     // ADR 0260 decision 8: the bounded blocking key and deadline travel in the stop reason (`upstream_cooldown@<key>@<untilMs>@<reason>@_page_N`; the prefix `upstream_cooldown` is what every reader matches), so the slot Event and the read model can tell a general skip from a class skip.
     const blockKey=/^[a-z]{3,20}(:[a-z]{3,20})?$/.test(String(blocked?.key||''))?blocked.key:null,blockUntil=Number.isSafeInteger(blocked?.until)?blocked.until:null,blockReason=/^[a-z][a-z0-9_]{1,31}$/.test(String(blocked?.reason||''))?blocked.reason:'unknown';
     fail('rate_limited','upstream_cooldown'+(blockKey&&blockUntil!==null?'@'+blockKey+'@'+blockUntil+'@'+blockReason+'@':'')+'_page_'+page);}
    else if(response.status!==200){
     // A known status or header signal is recorded before any body access. The bounded body is read only when that first look finds nothing, so a stalled body cannot delay a 403, a 429 or a header challenge.
     const signal=coordinator?await coordinator.after('letterboxd',{status:response.status,headers:response.headers,html:''}):null;
     const headerChallenge=signal?.reason==='challenge'||(typeof UpstreamCooldown!=='undefined'&&typeof UpstreamCooldown.isChallenge==='function'&&UpstreamCooldown.isChallenge(response.status,response.headers,''));
     let bodyChallenge=false;
     if(!signal&&!headerChallenge&&coordinator&&await coordinator.active()){
      const html=await UpstreamCooldown.readBodyBounded(response,32768);
      bodyChallenge=(await coordinator.after('letterboxd',{status:response.status,headers:response.headers,html}))?.reason==='challenge';
     }
     const challenge=headerChallenge||bodyChallenge;
     mark('diary_page_fetch','exit',{page,status:response.status,...(challenge?{challenge:true}:{})});
     receipt(challenge?'status_challenge':'http_error',{challenge,origin:challenge?(headerChallenge?'header':'body'):null});
     if(challenge)fail('blocked','challenge_page_'+page);
     else fail(outcomeOf(response.status),'http_'+response.status+'_page_'+page);}
    else{
     // A 200 with a known challenge signal is a BLOCKED answer, never a feed: the status and the headers are recorded first and alone (no body is read for them), and a failed body read
     // cannot hide them. A challenge page behind a 200 without a header is found by the shared classifier in the one body read below.
     const early=coordinator?await coordinator.after('letterboxd',{status:200,headers:response.headers,html:''}):null;
     if(early&&early.reason==='challenge'){mark('diary_page_fetch','exit',{page,status:200,challenge:true});receipt('challenge_200_header',{challenge:true,origin:'header'});fail('blocked','challenge_page_'+page);}
     else{
      let html;try{html=await response.text();}catch(e){mark('diary_page_fetch','error',{page,status:200});receipt('body_read_error');fail('failed','read:'+String(e.message).slice(0,120)+'_page_'+page);}
      if(!outcome){
       const late=coordinator?await coordinator.after('letterboxd',{status:200,headers:response.headers,html}):null;
       if(late&&late.reason==='challenge'){mark('diary_page_fetch','exit',{page,status:200,challenge:true});receipt('challenge_200_body',{challenge:true,origin:'body'});fail('blocked','challenge_page_'+page);}
      }
      if(!outcome){
       mark('diary_page_fetch','exit',{page,status:200,bytes:html.length});
       mark('diary_page_parse','enter',{page});
       parsed=parseFeed(html);
       mark('diary_page_parse','exit',{page,rows:parsed.rows.length});
       // A challenge page behind a 200 is a blocked answer even where no cooldown is coordinated.
       if(!parsed.recognized&&typeof UpstreamCooldown!=='undefined'&&typeof UpstreamCooldown.isChallenge==='function'&&UpstreamCooldown.isChallenge(200,response.headers,html)){receipt('challenge_200_body',{challenge:true,origin:'body'});fail('blocked','challenge_page_'+page);}
       receipt(parsed.recognized&&parsed.items?'feed_ok':'unrecognized_feed',{bytes:html.length,rows:parsed.rows.length,items:parsed.items});
      }
     }
    }
   }catch(e){receipt(httpStatus!==null?'post_response_error':e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'transport_error');fail('failed','fetch:'+String(e.message).slice(0,120));}
   // A feed without items is never an empty diary: no such answer is known, so it fails and keeps the coverage and the history.
   if(!outcome&&parsed&&(!parsed.recognized||!parsed.items))fail('failed','unrecognized_page_'+page);
   if(!outcome&&parsed){
    counts.pages++;counts.rows=parsed.rows.length;
    // ADR 0275 decision 4: the Film is named by the TMDB movie id (admitted when unknown) or TV id (never admitted). An item without a Film or a viewing id is counted and not stored: a TV item as `tv`, a movie as `unresolved`.
    let films=[];
    let stored={},survivors=new Map();
    try{
     stored=(await loadJSON(env,KEYS.history))?.entries||{};
     films=await LetterboxdDiaryFeed.resolveFeedFilms(env,parsed.rows,{remaining,entries:stored});
     const dates=new Set(parsed.rows.map(row=>row.watchedDate));
     survivors=await LetterboxdDiaryFeed.survivingFilms?.(env,Object.values(stored).filter(entry=>entry.filmId&&dates.has(entry.watchedDate)).map(entry=>entry.filmId))??survivors;
    }
    catch(e){fail('failed','resolve:'+String(e.message).slice(0,120)+'_page_'+page);}
    if(!outcome){
     const resolved=[];
     parsed.rows.forEach((row,i)=>{
      const film=films[i];
      if(row.mediaType==='tv'&&!(film?.filmId&&row.viewingId))counts.tv++;
      else if(!film?.filmId||!row.viewingId){
       counts.unresolved++;
       // The viewing id names an item; without one, the Film's slug and the day, numbered so that a second identical item is another.
       const base=row.viewingId?'viewing:'+row.viewingId:'day:'+(row.slug||row.title||'')+'|'+row.watchedDate;let key=base;
       for(let n=2;unmatched.includes(key);n++)key=base+'#'+n;
       unmatched.push(key);
      }
      else resolved.push({...row,filmId:film.filmId,lid:film.lid||null,tmdb:film.tmdb===undefined?row.tmdb:film.tmdb});
     });
     let rows=keyRows(resolved);firstRows=rows;
     const pageKeys=new Set(rows.map(row=>row.key)),observedAt=new Date(now).toISOString();
     mark('diary_history_merge','enter',{page});
     gap=feedGap(await loadJSON(env,KEYS.history),parsed.rows,rows,survivors);
     counts.overflowSuspected=!!gap;
     if(gap&&onGap)await onGap(gap);
     let refused=new Set();
     const merged=await mergeStoredJSON(env,KEYS.history,emptyHistory(),history=>{
      refused=feedConflicts(history,rows,survivors);
      const accepted=rows.filter(row=>!refused.has(row.key)),fresh=accepted.filter(row=>!history.entries[row.key]);
      takeOverDayEntries(history,accepted,survivors);
      mergeRows(history,accepted,[],observedAt,page,tally);
      for(const row of fresh)history.entries[row.key].filmId=row.filmId;
      return accepted.length?history:null;
     });
     for(const key of refused)tally.conflicts.add(key);
     // A refused item of a newer day leaves that Film's older days unable to stand in for it: they prove no fact.
     const held=rows.filter(row=>refused.has(row.key));
     rows=rows.filter(row=>!refused.has(row.key)&&!held.some(other=>other.filmId===row.filmId&&other.watchedDate>row.watchedDate));
     mark('diary_history_merge','exit',{page,entries:Object.keys(merged?.entries||{}).length});
     if(afterPage&&pageKeys.size){mark('diary_facts_apply','enter',{page});try{await afterPage({page,rows,next:false,history:merged,readAt:startedAt});}catch(e){mark('diary_facts_apply','error',{page});fail('failed','after_page:'+String(e.message).slice(0,120)+'_page_'+page);}mark('diary_facts_apply','exit',{page});}
    }
    if(!outcome){
     for(const row of parsed.rows){
      if(!coverage.newestWatchedDate||row.watchedDate>coverage.newestWatchedDate)coverage.newestWatchedDate=row.watchedDate;
      if(!coverage.oldestWatchedDate||row.watchedDate<coverage.oldestWatchedDate)coverage.oldestWatchedDate=row.watchedDate;
     }
     if(progressWrites){mark('diary_state_checkpoint','enter',{page});await commitCursor(env,await readCursor(env),{coverage:{...coverage},resumePage},stamp,{progressOnly:true});mark('diary_state_checkpoint','exit',{page});}
     if(onPage&&!await onPage({page,next:null,pagesRead:counts.pages,unmatched})){stopReason='lease_lost';halted=true;}
    }
   }
  }
  Object.assign(counts,{added:tally.added.size,updated:tally.updated.size,unchanged:[...tally.seen].filter(key=>!tally.added.has(key)&&!tally.updated.has(key)&&!tally.conflicts.has(key)).length,conflicts:tally.conflicts.size});
  if(!outcome){outcome=counts.pages?'recent_window':'partial';if(!stopReason)stopReason=counts.pages?'recent_window_only':'step_budget';}
  const succeeded=outcome==='recent_window';
  const failed=['failed','blocked','rate_limited'].includes(outcome);
  const state={schemaVersion:1,lastAttemptAt:startedAt,lastSuccessAt:succeeded?startedAt:previous.lastSuccessAt||null,lastFailureAt:failed?startedAt:previous.lastFailureAt||null,
   lastOutcome:outcome,stopReason,counts,coverage,resumePage};
  mark('diary_state_save','enter');
  const saved=await commitCursor(env,read,state,stamp);
  mark('diary_state_save','exit',{outcome});
  // `next` retries this same page when it was not read. A read page, successful or failed, has nothing further to fetch.
  return {...state,historicalCoverage:'incomplete',feedGap:gap,firstPageRows:firstRows,next:!failed&&counts.pages===0&&halted?{page:1,mode:'recent'}:null,halted,merged:cursorMigrated(saved),cursor:{coverage:saved?.coverage||coverage,resumePage:saved?.resumePage??resumePage}};
 }
 // Read side: state, per-film aggregates and, for one film, its entries. Never writes or fetches.
 async function readHistory(env,{filmId=null}={}){
  const [state,history]=await Promise.all([loadJSON(env,KEYS.state),loadJSON(env,KEYS.history)]);
  const films=summarize(history),entries=Object.values(history?.entries||{});
  const body={schemaVersion:1,enabled:enabled(env),state:state||null,entries:entries.length,unresolvedEntries:entries.filter(entry=>!entry.identity&&!entry.filmId).length,films:Object.keys(films).length};
  if(filmId!=null){
   // The totals are of the entries listed: asked by film id, entries with and without a lid are one Film's.
   const own=entries.filter(entry=>entry.identity?.value===filmId||entry.filmId===filmId);
   const totals=summarize({entries:own.map(entry=>({...entry,identity:{value:filmId}}))})[filmId];
   body.film={filmId,...(totals||{viewingCount:0,viewingCountExact:true,lastWatchedAt:null,rewatches:0,rewatchesExact:true}),entries:own.sort((a,b)=>a.watchedDate<b.watchedDate?1:a.watchedDate>b.watchedDate?-1:0)};
  }
  return body;
 }
 return {KEYS,enabled,feedUrl,parseFeed,feedConflicts,takeOverFromDayEntry,takeOverDayEntries,feedGap,keyRows,dayGroups,mergeRows,summarize,ratingEvidence,syncHistory,readHistory,loadHistory:env=>loadJSON(env,KEYS.history),
  cursorMigrated,joinProgress,mergeCursor,readCursor,putCursor,emptyState};
})();
