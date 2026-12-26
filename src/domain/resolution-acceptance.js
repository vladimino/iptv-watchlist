// Scoring result to identity gate. Pure and storage-neutral. Discovery loads it for every resolver chunk; the scored gate is the only resolver.
function scoringEvidence(score){
 return {scorerVersion:score.scorerVersion??null,status:score.status??null,reason:score.reason??null,confidence:score.confidence??null,score:score.score??null,acceptedTmdbId:score.acceptedTmdbId??null,considered:score.considered||[]};
}
function candidateStatusForScore(score){
 if(score.status==='contradicted'&&score.reason==='contradicted_runtime')return 'duration_mismatch';
 if(score.status==='contradicted'&&score.reason==='contradicted_year')return 'no_confident_match';
 if(score.status==='ambiguous')return 'ambiguous';
 if(score.status==='no_confident_match')return 'no_confident_match';
 return null;
}
function suppliedDiscoveryFacts(raw){
 if(!raw||typeof raw!=='object')return null;
 const activity=raw.activity==='current'||raw.activity==='historical'||raw.activity==='expired'?raw.activity:null;
 return {eligible:raw.eligible===true?true:raw.eligible===false?false:null,activity,evidenceChanged:raw.evidenceChanged===true?true:raw.evidenceChanged===false?false:null,terminal:raw.terminal===true?true:raw.terminal===false?false:null};
}
function discoveryAuthorizes(discovery){
 if(!discovery||discovery.eligible!==true||discovery.activity!=='current')return false;
 if(discovery.terminal===true&&discovery.evidenceChanged!==true)return false;
 return true;
}
function tmdbClaims(film){
 return (film?.externalIds||[]).filter(item=>item?.scheme==='tmdb'&&item.value!=null&&item.value!=='').map(item=>({value:String(item.value),conflicting:!!item.conflicting}));
}
function identityCollision(film,tmdbId){
 const claims=tmdbClaims(film),values=[...new Set(claims.map(item=>item.value))];
 if(claims.some(item=>item.conflicting)||values.length>1||values.some(value=>value!==tmdbId))return true;
 if(film?.tmdbId!=null&&film.tmdbId!==''&&String(film.tmdbId)!==tmdbId)return true;
 if(Array.isArray(film?.conflictingTmdbIds)&&film.conflictingTmdbIds.length)return true;
 return !!(film?.canonicalIdentity&&film.canonicalIdentity!=='tmdb:'+tmdbId);
}
function trustedConfirmation(confirmation,tmdbId){
 if(!confirmation||typeof confirmation!=='object'||String(confirmation.tmdbId)!==tmdbId)return false;
 const evidence=confirmation.evidence;
 if(!evidence||typeof evidence!=='object')return false;
 if(confirmation.authority==='verified_decision'){const decision=evidence.decision;return !!decision&&decision.status==='verified'&&String(decision.tmdbId)===tmdbId;}
 if(confirmation.authority==='owner')return evidence.authority==='owner'&&evidence.reviewed===true&&String(evidence.tmdbId)===tmdbId;
 return false;
}
function detailNorm(value){return String(value??'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();}
function detailNumber(value){if(value==null||value==='')return null;const number=Number(value);return Number.isFinite(number)?number:null;}
function detailTitles(movie){return [movie?.title,movie?.original,...(movie?.aliases||[])].filter(Boolean);}
function detailYearCompatible(observationYear,candidateYear){return observationYear==null||candidateYear==null||Math.abs(observationYear-candidateYear)<=1;}
function genreToken(value){return detailNorm(typeof value==='string'?value:(value&&value.name)||'');}
function genreId(value){const id=typeof value==='number'?value:value&&typeof value==='object'?detailNumber(value.id):null;return id!=null&&id>0?id:null;}
const TMDB_GENRE_MUSIC=10402,TMDB_GENRE_DOCUMENTARY=99,TMDB_GENRE_TV_MOVIE=10770;
const MUSIC_GENRE_NAMES=new Set(['music','музыка','музыкальный','музика']);
const DOCUMENTARY_GENRE_NAMES=new Set(['documentary','документальный','документальний']);
const TV_MOVIE_GENRE_NAMES=new Set(['tv movie','телефильм','телефільм','телевизионный фильм']);
const NON_FEATURE_GENRE_NAMES=new Set([...MUSIC_GENRE_NAMES,...DOCUMENTARY_GENRE_NAMES,...TV_MOVIE_GENRE_NAMES]);
const FILM_EPG_CATEGORY=new Set(['фильм','фільм','кино','кіно','телефильм','телефільм','movie','film','cinema']);
const CONCERT_EPG_CATEGORY=new Set(['концерт','concert','concerts','live','музыка','музика','music']);
const PERFORMANCE_PHRASES=['live at','live in','live from','in concert','concert film','concert recording','filmed live','live performance','recorded live','performing live','запись концерта','запись выступления','живой концерт'];
const OVERVIEW_PHRASES=PERFORMANCE_PHRASES.filter(phrase=>phrase!=='live in');
const WEAK_CONCERT_TOKENS=new Set(['live','concert','концерт']);
function genreFacts(movie){
 const ids=new Set(),unnamed=[];
 for(const value of [...(movie?.genres||[]),...(movie?.genreIds||[])]){
  if(typeof value==='number'){if(value>0)ids.add(value);continue;}
  const id=genreId(value);
  if(id!=null)ids.add(id);
  else{const name=genreToken(value);if(name)unnamed.push(name);}
 }
 return {ids,unnamed};
}
function listedGenre(facts,id,names){return facts.ids.has(id)||facts.unnamed.some(name=>names.has(name));}
function featureGenre(facts){
 for(const id of facts.ids)if(id!==TMDB_GENRE_MUSIC&&id!==TMDB_GENRE_TV_MOVIE&&id!==TMDB_GENRE_DOCUMENTARY)return true;
 return facts.unnamed.some(name=>!NON_FEATURE_GENRE_NAMES.has(name));
}
function concertBroadcastCategory(categories){
 const tokens=[...(categories||[])].map(detailNorm).filter(Boolean);
 if(!tokens.length)return false;
 const parts=tokens.flatMap(token=>token.split(' ').filter(Boolean));
 if(parts.some(part=>FILM_EPG_CATEGORY.has(part)))return false;
 return parts.some(part=>CONCERT_EPG_CATEGORY.has(part));
}
function titlePerformanceText(movie,observation){
 return detailNorm([observation?.normalizedTitle,observation?.title,movie?.title,movie?.original,...(movie?.aliases||[])].filter(Boolean).join(' '));
}
function overviewPerformanceText(movie){return detailNorm(movie?.overview||'');}
function phraseHit(text,phrases){
 if(!text)return false;
 const padded=' '+text+' ';
 return phrases.some(phrase=>padded.includes(' '+phrase+' '));
}
function recordingPhrase(text,phrases){return phraseHit(text,phrases)||!!text&&text.includes('концертн');}
function independentlyRecorded(titles,overview){
 return recordingPhrase(titles,PERFORMANCE_PHRASES)&&recordingPhrase(overview,OVERVIEW_PHRASES);
}
function genreListPresent(movie){return Array.isArray(movie?.genres)||Array.isArray(movie?.genreIds);}
function overviewConcertToken(text){return !!text&&text.split(' ').some(token=>token==='concert'||token.startsWith('концерт'));}
// ADR 0150 amendment 2026-12-26: a top-billed role that says both "Self" and Host, Judge or Contestant marks a likely TV show. It only holds for the owner.
const SELF_ROLE_TOKENS=new Set(['self','himself','herself','themselves','себя']);
const SHOW_ROLE_TOKENS=new Set(['host','hosts','cohost','judge','judges','contestant','contestants','ведущий','ведущая','судья','судьи','жюри','участник','участница','конкурсант','конкурсантка']);
function selfShowRole(movie){
 return (movie?.characters||[]).some(character=>{const tokens=detailNorm(character).split(' ');return tokens.some(token=>SELF_ROLE_TOKENS.has(token))&&tokens.some(token=>SHOW_ROLE_TOKENS.has(token));});
}
function admissionPolicy(movie,observation){
 const facts=genreFacts(movie);
 if(listedGenre(facts,TMDB_GENRE_DOCUMENTARY,DOCUMENTARY_GENRE_NAMES))return 'documentary';
 if(featureGenre(facts))return null;
 const titles=titlePerformanceText(movie,observation),overview=overviewPerformanceText(movie);
 const strong=recordingPhrase(titles,PERFORMANCE_PHRASES)||recordingPhrase(overview,OVERVIEW_PHRASES);
 const proven=independentlyRecorded(titles,overview);
 const category=concertBroadcastCategory(observation?.categories);
 if(listedGenre(facts,TMDB_GENRE_MUSIC,MUSIC_GENRE_NAMES)){
  if(category||strong)return 'concert';
  if(titles.split(' ').some(token=>WEAK_CONCERT_TOKENS.has(token))||overviewConcertToken(overview))return 'ambiguous';
  return null;
 }
 if(listedGenre(facts,TMDB_GENRE_TV_MOVIE,TV_MOVIE_GENRE_NAMES)){
  if(proven||(category&&strong))return 'concert';
  return null;
 }
 if(proven)return 'concert';
 // TMDB listed no genre at all: nothing separates a Documentary or a concert recording from a feature, so title, year and runtime alone never verify it.
 if(!facts.ids.size&&!facts.unnamed.length&&genreListPresent(movie))return 'unclassified';
 return null;
}
// AIR-501 (ADR 0169): writer-only classification for `catalog_policy_exclude@1`. The detail gate and the programme overlay keep using admissionPolicy.
// A card with no feature genre (Music alone, TV Movie alone, or no genre at all) is reachable by the owner writer when its stored synopsis names a performance
// or a documentary in plain words. A word in the title alone is not evidence, and a card with an empty or placeholder synopsis stays out of reach of the writer.
const CLEANUP_CONCERT_TERMS=/концерт|koncert|concert|выступлен|выступил|выступа|performance|performed|filmed live|live (at|in|from)|турне|\btour\b|festival|фестивал/;
const CLEANUP_DOCUMENTARY_TERMS=/документальн|documentary/;
// ADR 0171: films the owner reviewed against the TMDB card on 2026-11-18, whose stored synopsis is empty, a placeholder, or names no performance or documentary word.
// A listed id is reached only while the stored card still has no feature genre and matches the reviewed title, year and runtime exactly.
const OWNER_REVIEWED_POLICY_EXCLUSIONS={
 '450202':{kind:'concert',title:'Britney Spears: Apple Music Festival',year:2016,runtime:88},
 '1126350':{kind:'concert',title:'DJ BoBo - EVOLUT30N',year:2023,runtime:134},
 '1603159':{kind:'concert',title:'TesseracT: RADAR',year:2025,runtime:90},
 '1623086':{kind:'documentary',title:'Арктика. Очищение',year:2020,runtime:55},
 '569928':{kind:'documentary',title:'Большой белый танец',year:null,runtime:68},
 '1603299':{kind:'documentary',title:'Северный морской путь, или Русская дорога в океане',year:null,runtime:64}
};
function ownerReviewedPolicy(movie){
 const entry=movie?.tmdbId==null?null:OWNER_REVIEWED_POLICY_EXCLUSIONS[String(movie.tmdbId)];
 if(!entry)return null;
 if(detailNorm(movie.title)!==detailNorm(entry.title))return null;
 if((detailNumber(movie.year)??null)!==entry.year||detailNumber(movie.runtime)!==entry.runtime)return null;
 return entry.kind;
}
function catalogCleanupPolicy(movie,observation){
 const base=admissionPolicy(movie,observation);
 if(base==='documentary'||base==='concert'||base==='ambiguous')return base;
 const facts=genreFacts(movie);
 if(featureGenre(facts))return base;
 const reviewed=ownerReviewedPolicy(movie);
 const noGenre=!facts.ids.size&&!facts.unnamed.length;
 if(!noGenre&&!listedGenre(facts,TMDB_GENRE_MUSIC,MUSIC_GENRE_NAMES)&&!listedGenre(facts,TMDB_GENRE_TV_MOVIE,TV_MOVIE_GENRE_NAMES))return base;
 if(reviewed)return reviewed;
 const text=overviewPerformanceText(movie);
 if(CLEANUP_DOCUMENTARY_TERMS.test(text))return 'documentary';
 if(CLEANUP_CONCERT_TERMS.test(text))return 'concert';
 return base;
}
// ADR 0172: TMDB ids the owner has retired from the catalog on policy grounds (a recording of a real concert or a documentary): the 160 distinct ids that
// `catalog_policy_exclude@1` had written by 2026-11-18T14:30Z, plus the six reviewed ids below that are still awaiting an owner GO. A new observation of such a film
// must not reach `detail_verified` or an owner confirmation while the catalog holds no current admission of it. A film retired by the writer is added here in the same change.
const OWNER_POLICY_EXCLUDED_TMDB_IDS=new Set((
  '1777,1781,5205,11019,11194,11401,13576,16971,17210,18570,23710,24964,24970,25326,26695,32562,36569,38178,46077,49294'+','+
  '53194,53505,54487,54518,57436,57586,59490,60234,60868,62941,63371,63973,70760,72334,75720,82914,86822,93333,96821,96844'+','+
  '101267,108848,110445,114207,123431,124075,124835,148686,152940,192657,223936,237523,238858,246400,246818,249407,251909'+','+
  '252384,252511,281091,301056,335844,348421,352342,353047,364933,380171,394189,397619,424289,428144,431339,438517,444246'+','+
  '450494,478456,489087,496599,500107,505191,515042,515245,516259,523579,525364,534012,540003,541572,543836,549559,561325'+','+
  '566222,566232,576234,576716,586534,590390,603106,612654,615381,618548,634571,654754,655125,656690,662244,685530,686970'+','+
  '724460,751135,761960,773736,785554,797594,801575,821546,842356,856184,899082,933249,936625,949583,957457,962288,972545'+','+
  '977021,988831,1012444,1014890,1044610,1058699,1063549,1081789,1094451,1094473,1134011,1227976,1255187,1256250,1259918'+','+
  '1273871,1275027,1275598,1326142,1356259,1360677,1370481,1440718,1451867,1467479,1491570,1522301,1527005,1586129,1597390'+','+
  '1612018,1631532,1644360,1650306,1758404,450202,1126350,1603159,1623086,569928,1603299'
 ).split(','));
function ownerPolicyExcludedTmdb(tmdbId){return tmdbId!=null&&tmdbId!==''&&OWNER_POLICY_EXCLUDED_TMDB_IDS.has(String(tmdbId));}
function retiredFilmDecision(result,observationKey,score,provenance,authority){
 return {...result,outcome:'candidate_decision',reason:'owner_policy_excluded',candidateDecision:{status:'no_confident_match',observationKey,reason:'owner_policy_excluded',evidence:scoringEvidence(score),provenance:{...provenance,authority}}};
}
function verifyTmdbDetail(detail,tmdbId,observation,competitors,structural){
 const movie=detail?.evidence?.movie;
 if(detail?.authority!=='tmdb_detail'||!movie||typeof movie!=='object')return {ok:false,hold:'needs',reason:'detail_incomplete'};
 if(String(movie.id)!==tmdbId)return {ok:false,hold:'needs',reason:'detail_id_mismatch'};
 const normalized=detailNorm(observation?.normalizedTitle),form=structural?reversibleStructuralForm(observation?.normalizedTitle||observation?.title,structural.form):null;
 if(structural&&(!form||form.reason!==structural.reason||form.form!==detailNorm(structural.form)))return {ok:false,hold:'candidate',status:'no_confident_match',reason:'detail_title_mismatch'};
 const expected=form?form.form:normalized,matched=detailTitles(movie).find(title=>detailNorm(title)===expected);
 if(!matched)return {ok:false,hold:'candidate',status:'no_confident_match',reason:'detail_title_mismatch'};
 const observationYear=detailNumber(observation?.year),releaseYear=detailNumber(movie.year),runtime=detailNumber(movie.runtime);
 if(observationYear!=null&&(releaseYear==null||Math.abs(observationYear-releaseYear)>1))return {ok:false,hold:'candidate',status:'no_confident_match',reason:'detail_year_mismatch'};
 const durations=[...(observation?.durations||[])].map(detailNumber).filter(value=>value!=null);
 const tolerance=observationYear==null?Math.max(10,runtime*0.12):Math.max(25,runtime*0.2);
 if(runtime==null||runtime<=0||!durations.some(duration=>Math.abs(runtime-duration)<=tolerance))return {ok:false,hold:'candidate',status:'duration_mismatch',reason:'detail_runtime_mismatch'};
 const rival=(competitors||[]).find(film=>String(film?.tmdbId)!==tmdbId&&detailTitles(film).some(title=>detailNorm(title)===expected)&&detailYearCompatible(observationYear,detailNumber(film?.year)));
 if(rival)return {ok:false,hold:'candidate',status:'ambiguous',reason:'detail_competing_version'};
 return {ok:true,runtime,releaseYear,matchedTitle:detailNorm(matched),structural:form};
}
// ADR 0304: a machine creates a NEW catalog Film only on a full match: the exact title (no structural form), a known EPG year within one (the
// detail check above bounds it) and a broadcast duration within max(10 minutes, 12%) of the TMDB runtime. Anything less waits for the owner.
// A Film the catalog already holds keeps the wider rules of the detail check.
function newFilmHold(observation,detail){
 if(detail.structural)return 'new_film_title_not_exact';
 if(detailNumber(observation?.year)==null)return 'new_film_year_unknown';
 const tolerance=Math.max(10,detail.runtime*0.12),durations=[...(observation?.durations||[])].map(detailNumber).filter(value=>value!=null);
 return durations.some(duration=>Math.abs(detail.runtime-duration)<=tolerance)?null:'new_film_runtime_mismatch';
}
// ADR 0316: a long EPG description that is almost verbatim the TMDB overview is independent evidence for the short-title adjacent-year hold, and for that hold only.
const DESCRIPTION_MIN_CHARS=150,DESCRIPTION_MIN_WORDS=25,DESCRIPTION_MIN_SIMILARITY=.9;
// The EPG ingest (src/sources.js) keeps this much of a programme description, so a description of that length is compared with the same length of the overview.
const DESCRIPTION_INGEST_LIMIT=700;
function descriptionWords(value){
 const text=detailNorm(value),words=text?text.split(' '):[];
 return text.length>=DESCRIPTION_MIN_CHARS&&words.length>=DESCRIPTION_MIN_WORDS?words:null;
}
// Dice coefficient over word bigrams with repeats. Null when either text is too short to prove anything.
function descriptionSimilarity(description,overview){
 const flat=value=>typeof value==='string'?value.replace(/\s+/g,' ').trim():'';
 let epg=flat(description),summary=flat(overview);
 // A cut description ends inside a word: both sides are cut at the ingest length and lose that last piece.
 if(epg.length>=DESCRIPTION_INGEST_LIMIT-1){
  const cut=text=>text.length<DESCRIPTION_INGEST_LIMIT-1?text:text.slice(0,DESCRIPTION_INGEST_LIMIT).replace(/ [^ ]*$/,'');
  epg=cut(epg);summary=cut(summary);
 }
 const left=descriptionWords(epg),right=descriptionWords(summary);
 if(!left||!right)return null;
 const pairs=new Map();
 for(let index=1;index<left.length;index++){const pair=left[index-1]+' '+left[index];pairs.set(pair,(pairs.get(pair)||0)+1);}
 let shared=0;
 for(let index=1;index<right.length;index++){const pair=right[index-1]+' '+right[index],count=pairs.get(pair)||0;if(count){shared++;pairs.set(pair,count-1);}}
 return 2*shared/(left.length+right.length-2);
}
// The similarity when the description confirms this identity so far, otherwise null. Exact title, the strict new-film runtime and no other known film of the
// same title (from the catalog or from the scored search hits, whatever its year) are all required. `input.namesakes`, the TMDB search without a year, is
// checked by the caller of this function.
function descriptionProof(input,score,tmdbId,detail,competingEditions){
 if(competingEditions.length||newFilmHold(input.observation,detail))return null;
 if((score.considered||[]).some(row=>String(row?.tmdbId)!==tmdbId&&row?.title?.quality===1))return null;
 const similarity=descriptionSimilarity(input.observation?.description,input.tmdbDetail.evidence.movie.overview);
 return similarity!=null&&similarity>=DESCRIPTION_MIN_SIMILARITY?Math.round(similarity*1000)/1000:null;
}
function acceptScoredIdentity(input={}){
 const score=input.score||{},observationKey=input.observationKey??null,scoredKey=score.observationKey??null;
 const pinned=input.pinnedProgrammeRunId??null,observed=input.observationProgrammeRunId??null;
 const discovery=suppliedDiscoveryFacts(input.discovery);
 const film=input.film||null;
 const scoring={observationKey:scoredKey,...scoringEvidence(score)};
 const provenance={observationKey,scoredObservationKey:scoredKey,scorerVersion:scoring.scorerVersion,status:scoring.status,reason:scoring.reason,programmeRunId:observed,pinnedProgrammeRunId:pinned,discovery};
 const result={observationKey,scoring,provenance,outcome:null,reason:null,candidateDecision:null,transition:null,filmChange:null,linkEvidence:null};
 if(!observationKey)return {...result,outcome:'refused',reason:'missing_observation_key'};
 if(scoredKey!==observationKey)return {...result,outcome:'refused',reason:'observation_key_mismatch'};
 if(!pinned||observed!==pinned)return {...result,outcome:'refused',reason:'stale_generation'};
 const mapped=candidateStatusForScore(score);
 if(mapped){
  if(!discoveryAuthorizes(discovery))return {...result,outcome:'refused',reason:'not_actionable'};
  return {...result,outcome:'candidate_decision',reason:scoring.reason,candidateDecision:{status:mapped,observationKey,reason:scoring.reason,evidence:scoringEvidence(score),provenance}};
 }
 if(score.status!=='accepted'||score.acceptedTmdbId==null||score.acceptedTmdbId==='')return {...result,outcome:'refused',reason:scoring.reason||'not_accepted'};
 const tmdbId=String(score.acceptedTmdbId);
 if(identityCollision(film,tmdbId))return {...result,outcome:'refused',reason:'identity_collision'};
 const confirmed=trustedConfirmation(input.confirmation,tmdbId);
 if(confirmed&&film?.canonicalIdentity==='tmdb:'+tmdbId&&(input.appliedObservationKeys||[]).includes(observationKey))return {...result,outcome:'already_applied',reason:'already_applied'};
 if(!discoveryAuthorizes(discovery))return {...result,outcome:'refused',reason:'not_actionable'};
 if(input.tmdbDetail){
  const detail=verifyTmdbDetail(input.tmdbDetail,tmdbId,input.observation,input.competitors,input.score?.titleBasis?.structural||null);
  if(!detail.ok&&detail.hold==='candidate')return {...result,outcome:'candidate_decision',reason:detail.reason,candidateDecision:{status:detail.status,observationKey,reason:detail.reason,evidence:scoringEvidence(score),provenance:{...provenance,authority:'tmdb_detail'}}};
  if(!detail.ok)return {...result,outcome:'needs_verification',reason:detail.reason};
  const policy=admissionPolicy(input.tmdbDetail?.evidence?.movie,input.observation);
  if(policy==='documentary'||policy==='concert'){
   const reason=policy==='documentary'?'documentary_excluded':'concert_recording';
   return {...result,outcome:'candidate_decision',reason,candidateDecision:{status:'no_confident_match',observationKey,reason,evidence:scoringEvidence(score),provenance:{...provenance,authority:'tmdb_detail'}}};
  }
  // A retired film re-enters only through a reviewed change to the list: no new observation key and no owner confirmation admits it again.
  if(!film&&ownerPolicyExcludedTmdb(tmdbId))return retiredFilmDecision(result,observationKey,score,provenance,'tmdb_detail');
  if(policy==='ambiguous'&&!confirmed)return {...result,outcome:'needs_verification',reason:'concert_recording_ambiguous'};
  if(policy==='unclassified'&&!confirmed)return {...result,outcome:'needs_verification',reason:'genre_evidence_missing'};
  if(!confirmed&&selfShowRole(input.tmdbDetail.evidence.movie))return {...result,outcome:'needs_verification',reason:'tv_show_cast'};
  const observationYear=detailNumber(input.observation?.year),yearGap=observationYear==null||detail.releaseYear==null?null:Math.abs(observationYear-detail.releaseYear);
  let descriptionMatch=null;
  // True when only the TMDB namesake search is missing.
  let namesakeSearch=false;
  if(!confirmed&&yearGap===1&&shortTitle(input.observation?.normalizedTitle||input.observation?.title)){
   const competingEditions=(input.competitors||[]).filter(film=>String(film?.tmdbId)!==tmdbId&&detailTitles(film).some(title=>detailNorm(title)===detail.matchedTitle)).map(film=>({tmdbId:String(film.tmdbId),year:detailNumber(film.year)}));
   descriptionMatch=descriptionProof(input,score,tmdbId,detail,competingEditions);
   if(descriptionMatch!=null){
    namesakeSearch=!Array.isArray(input.namesakes);
    if(namesakeSearch||input.namesakes.some(film=>String(film?.tmdbId)!==tmdbId))descriptionMatch=null;
   }
   if(descriptionMatch==null)return {...result,outcome:'needs_verification',reason:'short_title_adjacent_year',...(competingEditions.length?{competingEditions}:{}),...(namesakeSearch?{namesakeSearch:true}:{})};
  }
  const hold=input.newFilm===true?newFilmHold(input.observation,detail):null;
  if(hold)return {...result,outcome:'needs_verification',reason:hold};
  return {...result,outcome:'detail_verified',reason:'tmdb_detail',transition:{kind:'identity_transition',observationKey,tmdbId,programmeRunId:pinned,provenance,authority:'tmdb_detail',detail:{movieId:tmdbId,runtime:detail.runtime,releaseYear:detail.releaseYear,matchedTitle:detail.matchedTitle,...(descriptionMatch==null?{}:{descriptionMatch})}}};
 }
 if(!film&&ownerPolicyExcludedTmdb(tmdbId))return retiredFilmDecision(result,observationKey,score,provenance,'owner_policy_excluded');
 if(!confirmed)return {...result,outcome:'needs_verification',reason:'needs_verification'};
 return {...result,outcome:'trusted_acceptance',reason:'confirmed_identity',transition:{kind:'identity_transition',observationKey,tmdbId,programmeRunId:pinned,provenance,authority:input.confirmation.authority}};
}
function filmAdmissionInput(film){
 if(!film||typeof film!=='object')return {movie:null,observation:null};
 const overview=typeof film.overview==='string'&&film.overview?film.overview:(typeof film.synopsis==='string'?film.synopsis:'');
 const movie={title:film.title,original:film.original,aliases:film.aliases,genres:film.genres,genreIds:film.genreIds,overview,tmdbId:film.tmdbId==null?null:String(film.tmdbId),year:film.year??null,runtime:film.runtime??null};
 const observation={title:film.title,normalizedTitle:film.normalizedTitle||film.title,categories:Array.isArray(film.categories)?film.categories:[]};
 return {movie,observation};
}
function policyExcludedPresentedFilm(film){
 const {movie,observation}=filmAdmissionInput(film);
 if(!movie)return false;
 const policy=admissionPolicy(movie,observation);
 return policy==='documentary'||policy==='concert';
}
